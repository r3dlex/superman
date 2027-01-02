import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import type { Http, HttpRequest } from "../src/identity.ts";
import { parseHttpsRemoteUrl } from "../src/remote.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import { hangingChild } from "./helpers/hangingChild.ts";

type DoctorResult = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };
type DoctorOptions = { cwd: string; host?: ExecHost; env?: NodeJS.ProcessEnv; http?: Http; now?: () => number };
const run = cliRun as unknown as (args: string[], options: DoctorOptions) => Promise<DoctorResult>;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const now = 1_700_000_000_000;
const DENO_VERSION = "deno 2.9.8 (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n";
const PLATFORM = `${process.platform}-${process.arch}`;
const { privateKey } = generateKeyPairSync("rsa", {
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

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "superman-doctor-app-"));
  directories.push(path);
  return path;
}

type Fixture = { root: string; key: string; denoBin: string; emptyPath: string };

function fixture(agent?: unknown): Fixture {
  const root = directory();
  const config = JSON.parse(valid) as Record<string, unknown>;
  const affected = config.affected as { enabled: boolean; cache: { local: boolean; actions: boolean } };
  affected.enabled = false;
  affected.cache.local = false;
  affected.cache.actions = false;
  if (agent) (config.identity as Record<string, unknown>).agent = agent;
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(config));
  mkdirSync(join(root, ".git"), { recursive: true });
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
        [PLATFORM]: { binarySha256: sha("deno") },
        digests: [{ name: "entry", path: "src/main.ts", sha256: sha("export {};\n") }],
      },
    }),
  );
  const denoBin = join(root, "deno");
  writeFileSync(denoBin, "deno");
  const key = join(root, "app.pem");
  writeFileSync(key, privateKey);
  chmodSync(key, 0o600);
  const emptyPath = join(root, "empty-path");
  mkdirSync(emptyPath);
  return { root, key, denoBin, emptyPath };
}

type Route = {
  program: string;
  args?: string[];
  startsWith?: string;
  stdout?: string;
  stderr?: string;
  code?: number;
  signal?: string | null;
  missing?: boolean;
  throwError?: unknown;
  hang?: boolean;
};

type Host = { host: ExecHost; calls: { program: string; args: string[] }[] };

function fakeHost(routes: Route[], execPath = "/opt/deno"): Host {
  const calls: { program: string; args: string[] }[] = [];
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly route: Route;
    constructor(program: string, options: { args: string[] }) {
      calls.push({ program, args: options.args });
      const route = routes.findLast(
        (entry) =>
          (entry.program === program || program.endsWith(`/${entry.program}`)) &&
          (entry.args === undefined || entry.args.join("\u0000") === options.args.join("\u0000")) &&
          (entry.startsWith === undefined || options.args.join(" ").startsWith(entry.startsWith)),
      );
      if (!route) throw new Error(`unexpected ${program} ${options.args.join(" ")}`);
      if (route.missing) throw Object.assign(new Error(`missing ${program}`), { name: "NotFound" });
      if (route.throwError !== undefined) throw route.throwError;
      this.route = route;
    }
    spawn() {
      if (this.route.hang) return hangingChild();
      return {
        pid: 1,
        stdout: stream(this.route.stdout ?? ""),
        stderr: stream(this.route.stderr ?? ""),
        status: Promise.resolve({ code: this.route.code ?? 0, signal: this.route.signal ?? null }),
        kill() {},
      };
    }
  }
  return {
    host: {
      Command: FakeCommand as unknown as ExecHost["Command"],
      kill() {},
      cwd: () => "/fake",
      mainModule: "file:///repo/src/main.ts",
      execPath: () => execPath,
    } as unknown as ExecHost,
    calls,
  };
}

type Call = { url: string; init: HttpRequest };

function fakeHttp(routes: Record<string, { status?: number; body: unknown }>): { http: Http; calls: Call[] } {
  const calls: Call[] = [];
  const http: Http = async (url: string, init: HttpRequest) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) return { status: 404, text: async () => JSON.stringify({ message: "not found" }) };
    return { status: route.status ?? 200, text: async () => JSON.stringify(route.body) };
  };
  return { http, calls };
}

function appRoutes(overrides: Record<string, { status?: number; body: unknown }> = {}) {
  return {
    "https://api.github.com/app": { body: { id: 123456, slug: "r3dlex-superman-bot" } },
    "https://api.github.com/app/installations?per_page=100": {
      body: [
        {
          id: 99,
          app_id: 123456,
          account: { login: "r3dlex" },
          permissions: EXPECTED_PERMISSIONS,
          repository_selection: "selected",
        },
      ],
    },
    "https://api.github.com/app/installations/99": {
      body: {
        id: 99,
        app_id: 123456,
        account: { login: "r3dlex" },
        permissions: EXPECTED_PERMISSIONS,
        repository_selection: "selected",
      },
    },
    "https://api.github.com/app/installations/99/access_tokens": {
      body: {
        token: "ghs_installation_token",
        expires_at: new Date(now + 3_600_000).toISOString(),
        permissions: EXPECTED_PERMISSIONS,
        repository_selection: "selected",
      },
    },
    "https://api.github.com/installation/repositories?per_page=100&page=1": {
      body: { total_count: 1, repositories: [{ full_name: "r3dlex/superman" }] },
    },
    ...overrides,
  };
}

function pushUrlRoutes(override: Partial<Route>): Route[] {
  return [
    { program: "git", args: ["remote", "get-url", "--push", "origin"], ...override },
    { program: "git", args: ["remote", "get-url", "--push", "--all", "origin"], ...override },
  ];
}

function baseRoutes(overrides: Route[] = []): Route[] {
  return [
    ...pushUrlRoutes({ stdout: "https://github.com/r3dlex/superman.git\n" }),
    {
      program: "git",
      args: ["config", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"],
      code: 1,
    },
    {
      program: "gh",
      args: ["auth", "status"],
      stdout:
        "github.com\n  ✓ Logged in to github.com account r3dlex-superman-bot[bot]\n  - Token scopes: 'repo', 'workflow'\n",
    },
    { program: "trivy", args: ["--version"], stdout: "Version: 0.76.1\n" },
    { program: "deno", args: ["--version"], stdout: DENO_VERSION },
    { program: "deno", startsWith: "eval", stdout: '{"main":"file:///tmp/$deno$eval.mts","exec":"/opt/deno"}\n' },
    { program: "node", args: ["--version"], stdout: "v26.0.0\n" },
    { program: "node", args: ["-p", "typeof Deno"], stdout: "undefined\n" },
    { program: "git", args: ["rev-parse", "--git-path", "superman/receipts"], stdout: ".git/superman/receipts\n" },
    { program: "git", args: ["rev-parse", "--path-format=absolute", "--git-common-dir"], stdout: ".git\n" },
    { program: "git", args: ["rev-parse", "HEAD"], stdout: `${"a".repeat(40)}\n` },
    ...overrides,
  ];
}

function environment(
  data: Fixture,
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    ARCHGATE_TELEMETRY: "0",
    SUPERMAN_APP_KEY_PATH: data.key,
    SUPERMAN_DENO_BIN: data.denoBin,
    SUPERMAN_NODE_BIN: "node",
    PATH: data.emptyPath,
    ...overrides,
  };
}

async function doctor(
  data: Fixture,
  routes: Route[] = baseRoutes(),
  env = environment(data),
  http = fakeHttp(appRoutes()),
  execPath = data.denoBin,
) {
  return run(["doctor"], {
    cwd: data.root,
    host: fakeHost(routes, execPath).host,
    env,
    http: http.http,
    now: () => now,
  });
}

function assertAndReadReceipt(path: string): string {
  expect(path).not.toBe("");
  return readFileSync(path, "utf8");
}

test("app mode passes with a verified installation, minted token and a doctor receipt", async () => {
  const data = fixture();
  const fake = fakeHttp(appRoutes());
  const result = await doctor(data, baseRoutes(), environment(data), fake);

  expect(result).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "", receipt: expect.any(String) });
  const receipt = assertAndReadReceipt(result.receipt ?? "");
  expect(receipt).not.toContain("ghs_installation_token");
  expect(JSON.parse(receipt)).toMatchObject({
    kind: "doctor",
    repo: "r3dlex/superman",
    verdict: "pass",
    tools: {
      superman: RELEASE_VERSION,
      deno: "2.9.8",
      node: "v26.0.0",
      trivy: "0.76.1",
      runtime: {
        form: "source",
        entrypoint: "file:///repo/src/main.ts",
        executable: data.denoBin,
        executableSha256: sha("deno"),
        v8: "14.2.231.9",
        typescript: "5.9.2",
        nodeDenoGlobal: "undefined",
        digests: { entry: sha("export {};\n") },
      },
    },
    results: expect.arrayContaining([
      { gate: "push-remote", status: "pass" },
      { gate: "push-credential", status: "pass" },
      { gate: "identity", status: "pass" },
      { gate: "trivy", status: "pass" },
      { gate: "runtime", status: "pass" },
    ]),
  });
  expect(fake.calls.some((call) => call.url.endsWith("/user"))).toBe(false);
});

test("an independently supplied token is unverifiable as the agent and fails alone", async () => {
  const data = fixture();
  const fake = fakeHttp(appRoutes());
  const result = await doctor(data, baseRoutes(), environment(data, { GH_TOKEN: "a-user-token" }), fake);
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr: "doctor: independently supplied GH_TOKEN cannot be verified as the agent\n",
    receipt: expect.any(String),
  });
  expect(fake.calls.some((call) => call.url.endsWith("/user"))).toBe(false);
  expect(assertAndReadReceipt(result.receipt ?? "")).not.toContain("a-user-token");
});

test("a push remote that is not the App upstream fails alone", async () => {
  const data = fixture();
  const result = await doctor(data, baseRoutes(pushUrlRoutes({ stdout: "git@github.com:other/repo.git\n" })));
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: push remote origin is other/repo, expected r3dlex/superman\n");
});

test("installation permissions outside the expected set fail alone", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes(),
    environment(data),
    fakeHttp(
      appRoutes({
        "https://api.github.com/app/installations/99": {
          body: {
            id: 99,
            app_id: 123456,
            account: { login: "r3dlex" },
            permissions: { ...EXPECTED_PERMISSIONS, administration: "write" },
            repository_selection: "selected",
          },
        },
      }),
    ),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("doctor: installation permissions differ from the expected set");
  expect(result.stderr.trim().split("\n")).toHaveLength(1);
});

test("token permissions outside the expected set fail alone", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes(),
    environment(data),
    fakeHttp(
      appRoutes({
        "https://api.github.com/app/installations/99/access_tokens": {
          body: {
            token: "ghs_installation_token",
            expires_at: new Date(now + 3_600_000).toISOString(),
            permissions: { ...EXPECTED_PERMISSIONS, issues: "write" },
            repository_selection: "selected",
          },
        },
      }),
    ),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("doctor: token permissions differ from the expected set");
  expect(result.stderr.trim().split("\n")).toHaveLength(1);
});

test("repository coverage beyond identity.agent.app.repos fails alone", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes(),
    environment(data),
    fakeHttp(
      appRoutes({
        "https://api.github.com/installation/repositories?per_page=100&page=1": {
          body: {
            total_count: 2,
            repositories: [{ full_name: "r3dlex/superman" }, { full_name: "r3dlex/extra" }],
          },
        },
      }),
    ),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: installation covers repos beyond identity.agent.app.repos: r3dlex/extra\n");
});

test("an approver in gh auth status fails alone", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes([
      {
        program: "gh",
        args: ["auth", "status"],
        stdout: "github.com\n  ✓ Logged in to github.com account br4vesirrobin\n  - Token scopes: 'repo', 'workflow'\n",
      },
    ]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: gh auth status names an approver: br4vesirrobin\n");
});

test("TSRS_FAST and a non-zero ARCHGATE_TELEMETRY each fail on one line", async () => {
  const data = fixture();
  const fast = await doctor(data, baseRoutes(), environment(data, { TSRS_FAST: "1" }));
  expect(fast.code).toBe(1);
  expect(fast.stderr).toBe("doctor: TSRS_FAST is set; the pinned tsrs run is not reproducible\n");

  const telemetry = await doctor(data, baseRoutes(), environment(data, { ARCHGATE_TELEMETRY: "1" }));
  expect(telemetry.code).toBe(1);
  expect(telemetry.stderr).toBe('doctor: ARCHGATE_TELEMETRY is "1"; expected "0"\n');
});

test("missing Trivy is a diagnostic with exit 0 that names the blocked full run", async () => {
  const data = fixture();
  const result = await doctor(data, baseRoutes([{ program: "trivy", args: ["--version"], missing: true }]));
  expect(result.code).toBe(0);
  expect(result.stdout).toBe(
    "doctor: ok\ndoctor: trivy not found; full local pre-PR/CI is blocked without the required scan\n",
  );
  expect(result.stdout).not.toContain("G11 runs in CI only");
  expect(JSON.parse(assertAndReadReceipt(result.receipt ?? ""))).toMatchObject({
    verdict: "pass",
    results: expect.arrayContaining([
      {
        gate: "trivy",
        status: "unarmed",
        reason: "trivy not found; full local pre-PR/CI is blocked without the required scan",
      },
    ]),
  });
});

test("a Trivy version different from the lock pin fails", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes([{ program: "trivy", args: ["--version"], stdout: "Version: 0.76.0\n" }]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: trivy 0.76.0 does not match the lock pin 0.76.1\n");
});

test("a runtime version different from the pin fails", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes([
      {
        program: "deno",
        args: ["--version"],
        stdout: "deno 2.9.7 (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n",
      },
    ]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: deno version is 2.9.7, expected 2.9.8\n");
});

test("a missing lock is one line and does not invent a Node pin", async () => {
  const data = fixture();
  rmSync(join(data.root, "superman.lock.json"));
  const result = await doctor(data);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: superman.lock.json: not found\n");
});

test("every failing condition is one line and the whole output stays within about 2 KB", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes([
      ...pushUrlRoutes({ stdout: "git@github.com:other/repo.git\n" }),
      {
        program: "gh",
        args: ["auth", "status"],
        stdout: "github.com\n  ✓ Logged in to github.com account br4vesirrobin\n  - Token scopes: 'repo', 'workflow'\n",
      },
      { program: "trivy", args: ["--version"], stdout: "Version: 0.76.0\n" },
      {
        program: "deno",
        args: ["--version"],
        stdout: "deno 2.9.7 (stable, release, aarch64-apple-darwin)\nv8 1\ntypescript 1\n",
      },
    ]),
    environment(data, { GH_TOKEN: "supplied", TSRS_FAST: "1", ARCHGATE_TELEMETRY: "1" }),
  );
  const lines = result.stderr.trim().split("\n");
  expect(result.code).toBe(1);
  expect(lines.length).toBeGreaterThanOrEqual(6);
  expect(lines.every((line) => line.startsWith("doctor: "))).toBe(true);
  expect(Buffer.byteLength(result.stderr, "utf8")).toBeLessThan(2048);
});

test("the doctor receipt is deterministic across two runs with the same clock", async () => {
  const data = fixture();
  const first = await doctor(data);
  const before = assertAndReadReceipt(first.receipt ?? "");
  const second = await doctor(data);
  expect(second.receipt).toBe(first.receipt);
  expect(assertAndReadReceipt(second.receipt ?? "")).toBe(before);
  expect(readdirSync(join(data.root, ".git", "superman", "receipts"))).toHaveLength(1);
});

const machineAgent = { mode: "machine-user", login: "r3dlex-bot" };

function machineRoutes(overrides: Route[] = []): Route[] {
  return baseRoutes([
    ...pushUrlRoutes({ stdout: "https://github.com/r3dlex-bot/superman.git\n" }),
    {
      program: "gh",
      args: ["auth", "status"],
      stdout: "github.com\n  ✓ Logged in to github.com account r3dlex-bot\n  - Token scopes: 'repo', 'workflow'\n",
    },
    { program: "gh", args: ["api", "/user"], stdout: '{"login":"r3dlex-bot"}\n' },
    {
      program: "gh",
      args: ["api", "repos/r3dlex/superman/collaborators/r3dlex-bot/permission"],
      stdout: '{"permission":"read"}\n',
    },
    ...overrides,
  ]);
}

function machineEnvironment(
  data: Fixture,
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    ARCHGATE_TELEMETRY: "0",
    GH_TOKEN: "bot-pat",
    SUPERMAN_DENO_BIN: data.denoBin,
    SUPERMAN_NODE_BIN: "node",
    PATH: data.emptyPath,
    ...overrides,
  };
}

test("machine-user mode passes with a read collaborator and the bot fork", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(data, machineRoutes(), machineEnvironment(data), fakeHttp({}));
  expect(result).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "", receipt: expect.any(String) });
  const receipt = assertAndReadReceipt(result.receipt ?? "");
  expect(receipt).not.toContain("bot-pat");
  expect(JSON.parse(receipt)).toMatchObject({
    results: expect.arrayContaining([{ gate: "permission", status: "pass" }]),
  });
});

test("machine-user mode refuses an approver login", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(
    data,
    machineRoutes([{ program: "gh", args: ["api", "/user"], stdout: '{"login":"br4vesirrobin"}\n' }]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: agent identity is an approver: br4vesirrobin\n");
});

test("machine-user mode refuses a login that is not the configured bot", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(
    data,
    machineRoutes([{ program: "gh", args: ["api", "/user"], stdout: '{"login":"someone-else"}\n' }]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: agent login is someone-else, expected r3dlex-bot\n");
});

test("machine-user mode refuses a collaborator permission other than read", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(
    data,
    machineRoutes([
      {
        program: "gh",
        args: ["api", "repos/r3dlex/superman/collaborators/r3dlex-bot/permission"],
        stdout: '{"permission":"write"}\n',
      },
    ]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: machine-user permission is write, expected read\n");
});

test("machine-user mode refuses a token without the repo/workflow scopes", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(
    data,
    machineRoutes([
      {
        program: "gh",
        args: ["auth", "status"],
        stdout: "github.com\n  ✓ Logged in to github.com account r3dlex-bot\n  - Token scopes: 'read:org'\n",
      },
    ]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: machine-user token lacks the repo/workflow scopes: read:org\n");
});

test("machine-user mode refuses an upstream push remote", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(data, machineRoutes(), machineEnvironment(data), fakeHttp({}));
  expect(result.code).toBe(0);
  const wrong = await doctor(
    data,
    machineRoutes(pushUrlRoutes({ stdout: "https://github.com/r3dlex/superman.git\n" })),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(wrong.code).toBe(1);
  expect(wrong.stderr).toBe("doctor: push remote origin is r3dlex/superman, expected r3dlex-bot/superman\n");
});

test("a failed identity read is a tool error, not a green result", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(
    data,
    machineRoutes([{ program: "gh", args: ["api", "/user"], stdout: "", code: 1 }]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("doctor: identity check failed");
});

test("an app key file wider than 600 fails with one line", async () => {
  const data = fixture();
  chmodSync(data.key, 0o644);
  const result = await doctor(data);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`doctor: app key file mode is wider than 600: ${data.key}\n`);
});

test("an app key file with owner execute is wider than 600", async () => {
  const data = fixture();
  chmodSync(data.key, 0o700);
  const result = await doctor(data);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`doctor: app key file mode is wider than 600: ${data.key}\n`);
});

test("a missing or unset app key file fails closed", async () => {
  const data = fixture();
  const missing = join(data.root, "absent.pem");
  const missingResult = await doctor(data, baseRoutes(), environment(data, { SUPERMAN_APP_KEY_PATH: missing }));
  expect(missingResult.code).toBe(1);
  expect(missingResult.stderr).toBe(`doctor: app key file is missing: ${missing}\n`);

  const unsetResult = await doctor(data, baseRoutes(), environment(data, { SUPERMAN_APP_KEY_PATH: undefined }));
  expect(unsetResult.code).toBe(1);
  expect(unsetResult.stderr).toBe("doctor: SUPERMAN_APP_KEY_PATH is not set\n");
});

test("a wrong App id fails alone", async () => {
  const data = fixture({
    mode: "app",
    app: {
      appId: 999,
      slug: "r3dlex-superman-bot",
      botLogin: "r3dlex-superman-bot[bot]",
      installationOwner: "r3dlex",
      repos: ["r3dlex/superman"],
    },
  });
  const result = await doctor(data);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: App id is 123456, expected 999\n");
});

test("a bot login that does not match the App slug fails alone", async () => {
  const data = fixture({
    mode: "app",
    app: {
      appId: 123456,
      slug: "r3dlex-superman-bot",
      botLogin: "r3dlex-other[bot]",
      installationOwner: "r3dlex",
      repos: ["r3dlex/superman"],
    },
  });
  const result = await doctor(data);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: botLogin r3dlex-other[bot] does not match App slug r3dlex-superman-bot\n");
});

test("a wrong installation account fails alone", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes(),
    environment(data),
    fakeHttp(
      appRoutes({
        "https://api.github.com/app/installations/99": {
          body: {
            id: 99,
            app_id: 123456,
            account: { login: "someone-else" },
            permissions: EXPECTED_PERMISSIONS,
            repository_selection: "selected",
          },
        },
      }),
    ),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: installation account is someone-else, expected r3dlex\n");
});

test("a wrong App slug fails alone", async () => {
  const data = fixture({
    mode: "app",
    app: {
      appId: 123456,
      slug: "other-bot",
      botLogin: "other-bot[bot]",
      installationOwner: "r3dlex",
      repos: ["r3dlex/superman"],
    },
  });
  const result = await doctor(data);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: App slug is r3dlex-superman-bot, expected other-bot\n");
});

test("missing repository coverage fails alone", async () => {
  const data = fixture({
    mode: "app",
    app: {
      appId: 123456,
      slug: "r3dlex-superman-bot",
      botLogin: "r3dlex-superman-bot[bot]",
      installationOwner: "r3dlex",
      repos: ["r3dlex/superman", "r3dlex/other"],
    },
  });
  const result = await doctor(
    data,
    baseRoutes(),
    environment(data),
    fakeHttp(
      appRoutes({
        "https://api.github.com/installation/repositories?per_page=100&page=1": {
          body: { total_count: 1, repositories: [{ full_name: "r3dlex/superman" }] },
        },
      }),
    ),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: installation does not cover: r3dlex/other\n");
});

test("an unexpected host failure is a one-line tool error", async () => {
  const data = fixture();
  const host: ExecHost = {
    Command: class {
      constructor() {
        throw new Error("boom");
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  const result = await run(["doctor"], {
    cwd: data.root,
    host,
    env: environment(data),
    http: fakeHttp(appRoutes()).http,
    now: () => now,
  });
  expect(result).toEqual({ code: 2, stdout: "", stderr: "doctor: tool failure\n" });
});

test("a lock without a Trivy pin fails", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  delete lock.tools.trivy;
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));
  const result = await doctor(data);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: trivy pin is missing from superman.lock.json\n");
});

test("an independently supplied GITHUB_TOKEN is unverifiable as the agent", async () => {
  const data = fixture();
  const result = await doctor(data, baseRoutes(), environment(data, { GITHUB_TOKEN: "a-user-token" }));
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: independently supplied GITHUB_TOKEN cannot be verified as the agent\n");
});

test("an App API failure is a tool error with exit 2", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes(),
    environment(data),
    fakeHttp(appRoutes({ "https://api.github.com/app": { status: 500, body: { message: "boom" } } })),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("doctor: GitHub API /app failed with 500\n");
});

test("a missing runtime is a tool error with exit 2", async () => {
  const data = fixture();
  const result = await doctor(data, baseRoutes(), environment(data, { SUPERMAN_DENO_BIN: undefined }));
  expect(result).toEqual({
    code: 2,
    stdout: "",
    stderr: "doctor: SUPERMAN_DENO_BIN is not set\n",
    receipt: expect.any(String),
  });
});

test("a pinned tool version different from the lock fails", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.pnpm = "12.16.1";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));
  const result = await doctor(data, baseRoutes([{ program: "pnpm", args: ["--version"], stdout: "12.16.0\n" }]));
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: pnpm 12.16.0 does not match the lock pin 12.16.1\n");
});

test("a missing pinned tool is a tool error", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.archgate = "0.61.0";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));
  const result = await doctor(data, baseRoutes([{ program: "archgate", args: ["--version"], missing: true }]));
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("doctor: archgate is not installed\n");
});

test("a correct pinned tool version passes and is recorded", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.pnpm = "12.16.1";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));
  const result = await doctor(data, baseRoutes([{ program: "pnpm", args: ["--version"], stdout: "12.16.1\n" }]));
  expect(result.code).toBe(0);
  const receipt = JSON.parse(assertAndReadReceipt(result.receipt ?? "")) as {
    results: { gate: string; status: string }[];
    tools: Record<string, unknown>;
  };
  expect(receipt.results).toContainEqual({ gate: "pins", status: "pass" });
  expect(receipt.tools).toMatchObject({ pnpm: "12.16.1" });
});

test("machine-user mode reports missing token scopes as an unarmed diagnostic", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(
    data,
    machineRoutes([
      {
        program: "gh",
        args: ["auth", "status"],
        stdout: "github.com\n  ✓ Logged in to github.com account r3dlex-bot\n",
      },
    ]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("doctor: ok\ndoctor: machine-user token scopes are not reported by gh auth status\n");
  expect(JSON.parse(assertAndReadReceipt(result.receipt ?? ""))).toMatchObject({
    results: expect.arrayContaining([
      { gate: "scopes", status: "unarmed", reason: "machine-user token scopes are not reported by gh auth status" },
    ]),
  });
});

test("machine-user mode refuses a /user body without a login", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(
    data,
    machineRoutes([{ program: "gh", args: ["api", "/user"], stdout: "{}\n" }]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("doctor: identity check failed\n");
});

test("machine-user mode refuses an unreadable collaborator permission", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(
    data,
    machineRoutes([
      {
        program: "gh",
        args: ["api", "repos/r3dlex/superman/collaborators/r3dlex-bot/permission"],
        stdout: "",
        code: 1,
      },
    ]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("doctor: cannot read the machine-user collaborator permission\n");
});

test("a pinned tool whose --version exits nonzero is a tool error", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.pnpm = "12.16.1";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));
  const result = await doctor(data, baseRoutes([{ program: "pnpm", args: ["--version"], code: 1 }]));
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("doctor: pnpm --version failed (pnpm: exit 1)\n");
});

test("a pinned tool without a parsable version fails", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.pnpm = "12.16.1";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));
  const result = await doctor(
    data,
    baseRoutes([{ program: "pnpm", args: ["--version"], stdout: "no version here\n" }]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: pnpm version is missing\n");
});

test("a Trivy --version that exits nonzero is a tool error", async () => {
  const data = fixture();
  const result = await doctor(data, baseRoutes([{ program: "trivy", args: ["--version"], code: 1 }]));
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("doctor: trivy --version failed\n");
});

test("a Trivy output without a version fails", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes([{ program: "trivy", args: ["--version"], stdout: "no version here\n" }]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: trivy version is missing\n");
});

test("a lock without a Node pin fails", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  delete lock.tools.node;
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));
  const result = await doctor(data);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: Node pin is missing from superman.lock.json\n");
});

test("missing runtime version evidence fails without inventing a tool version", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes([
      { program: "deno", args: ["--version"], stdout: "" },
      { program: "node", args: ["--version"], stdout: "" },
    ]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("doctor: deno version evidence is missing");
  expect(result.stderr).toContain("doctor: Node tool host version evidence is missing");
  const receipt = JSON.parse(assertAndReadReceipt(result.receipt ?? "")) as { tools: Record<string, unknown> };
  expect(receipt.tools).not.toHaveProperty("deno");
  expect(receipt.tools).not.toHaveProperty("node");
});

test("a lock schema error with a pointer prints the pointer", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as Record<string, unknown>;
  lock.extra = true;
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));
  const result = await doctor(data);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: superman.lock.json: /extra: unknown key\n");
});

test("an app key path that is a directory fails closed", async () => {
  const data = fixture();
  const keyDirectory = mkdtempSync(join(tmpdir(), "superman-doctor-key-dir-"));
  directories.push(keyDirectory);
  const result = await doctor(data, baseRoutes(), environment(data, { SUPERMAN_APP_KEY_PATH: keyDirectory }));
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`doctor: app key file is missing: ${keyDirectory}\n`);
});

test("an unresolvable receipt location is a tool error", async () => {
  const data = fixture();
  const result = await doctor(data, baseRoutes([{ program: "git", args: ["rev-parse", "HEAD"], stdout: "", code: 1 }]));
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("doctor: cannot resolve the receipt location\n");
});

test("an invalid head is refused when writing the receipt", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes([{ program: "git", args: ["rev-parse", "HEAD"], stdout: "not-a-sha\n" }]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("doctor: cannot write the doctor receipt: headSha is not a commit id");
});

test("doctor refuses an ambient credential helper for the push remote", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes([
      {
        program: "git",
        args: ["config", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"],
        stdout: "credential.helper\nosxkeychain\0",
      },
    ]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: push remote origin uses credential helper osxkeychain\n");
});

test("doctor refuses an ambient helper that is not reset before gh auth git-credential", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes([
      {
        program: "git",
        args: ["config", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"],
        stdout: "credential.helper\nosxkeychain\0credential.https://github.com.helper\n!gh auth git-credential\0",
      },
    ]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: push remote origin uses credential helper osxkeychain\n");
});

test("doctor allows a reset followed by gh auth git-credential for the push remote", async () => {
  const data = fixture();
  const scoped = await doctor(
    data,
    baseRoutes([
      helperRoute(
        "credential.helper\nosxkeychain\0credential.https://github.com.helper\n\0credential.https://github.com.helper\n!/opt/homebrew/bin/gh auth git-credential\0",
      ),
    ]),
  );
  expect(scoped.code).toBe(0);

  const globalReset = await doctor(
    data,
    baseRoutes([helperRoute("credential.helper\nosxkeychain\0credential.helper\n\0")]),
  );
  expect(globalReset.code).toBe(0);

  const spacedGh = await doctor(data, baseRoutes([helperRoute("credential.helper\n!gh  auth\t\tgit-credential\0")]));
  expect(spacedGh.code).toBe(0);
});

test("doctor refuses an SSH, multi-line, or embedded-credential push remote", async () => {
  const data = fixture();
  for (const remoteUrl of [
    "git@github.com:r3dlex/superman.git\n",
    "https://br4vesirrobin:ghp_secret@github.com/r3dlex/superman.git\n",
    "https://:ghp_secret@github.com/r3dlex/superman.git\n",
    "https://github.com/r3dlex/superman.git\nssh://git@github.com/r3dlex/superman.git\n",
  ]) {
    const result = await doctor(data, baseRoutes(pushUrlRoutes({ stdout: remoteUrl })));
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "doctor: push remote origin must use HTTPS without embedded credentials so Git authenticates with the agent token\n",
    );
  }
});

test("machine-user mode treats malformed /user JSON as a tool error instead of throwing", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(
    data,
    machineRoutes([{ program: "gh", args: ["api", "/user"], stdout: "not json\n" }]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("doctor: identity check failed\n");
});

test("machine-user mode treats malformed collaborator permission JSON as a tool error", async () => {
  const data = fixture(machineAgent);
  const result = await doctor(
    data,
    machineRoutes([
      {
        program: "gh",
        args: ["api", "repos/r3dlex/superman/collaborators/r3dlex-bot/permission"],
        stdout: "not json\n",
      },
    ]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("doctor: cannot read the machine-user collaborator permission\n");

  const nonZeroWithBody = await doctor(
    data,
    machineRoutes([
      {
        program: "gh",
        args: ["api", "repos/r3dlex/superman/collaborators/r3dlex-bot/permission"],
        stdout: '{"permission":"read"}\n',
        code: 1,
      },
    ]),
    machineEnvironment(data),
    fakeHttp({}),
  );
  expect(nonZeroWithBody.code).toBe(2);
  expect(nonZeroWithBody.stderr).toBe("doctor: cannot read the machine-user collaborator permission\n");
});

test("doctor bounds hanging gh and git subprocesses with explicit timeouts", async () => {
  vi.useFakeTimers();
  try {
    const data = fixture();
    const pending = doctor(data, baseRoutes([{ program: "gh", args: ["auth", "status"], hang: true }]));
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await Promise.race([pending, Promise.resolve("hung" as const)]);
    expect(result).not.toBe("hung");
    if (result === "hung") return;
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("doctor: gh auth status failed");

    const remotePending = doctor(data, baseRoutes(pushUrlRoutes({ hang: true })));
    await vi.advanceTimersByTimeAsync(120_000);
    const remoteResult = await Promise.race([remotePending, Promise.resolve("hung" as const)]);
    expect(remoteResult).not.toBe("hung");
    if (remoteResult === "hung") return;
    expect(remoteResult.code).toBe(2);
    expect(remoteResult.stderr).toContain("doctor: push remote origin is not configured");

    const missingRemote = await doctor(data, baseRoutes(pushUrlRoutes({ stdout: "", code: 1 })));
    expect(missingRemote.code).toBe(1);
    expect(missingRemote.stderr).toBe("doctor: push remote origin is not configured\n");

    const machine = fixture(machineAgent);
    const permissionPending = doctor(
      machine,
      machineRoutes([
        {
          program: "gh",
          args: ["api", "repos/r3dlex/superman/collaborators/r3dlex-bot/permission"],
          hang: true,
        },
      ]),
      machineEnvironment(machine),
      fakeHttp({}),
    );
    await vi.advanceTimersByTimeAsync(120_000);
    const permissionResult = await Promise.race([permissionPending, Promise.resolve("hung" as const)]);
    expect(permissionResult).not.toBe("hung");
    if (permissionResult === "hung") return;
    expect(permissionResult.code).toBe(2);
    expect(permissionResult.stderr).toBe("doctor: cannot read the machine-user collaborator permission\n");
  } finally {
    vi.useRealTimers();
  }
});

function helperRoute(stdout: string, code = 0): Route {
  return {
    program: "git",
    args: ["config", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"],
    stdout,
    code,
  };
}

test("doctor ignores unrelated URL-scoped, scheme-less case, username, port, and path helpers", async () => {
  const data = fixture();
  const unrelated = await doctor(
    data,
    baseRoutes([
      helperRoute(
        `${[
          "credential.https://gitlab.com.helper\nosxkeychain",
          "credential.http://github.com.helper\nosxkeychain",
          "credential.https://github.com:8443.helper\nosxkeychain",
          "credential.https://other@github.com.helper\nosxkeychain",
          "credential.https://:secret@github.com.helper\nosxkeychain",
          "credential.https://@github.com.helper\nosxkeychain",
          "credential.https://github.com?x.helper\nosxkeychain",
          "credential.https://github.com#x.helper\nosxkeychain",
          "credential.https://github.com/other.helper\nosxkeychain",
          "credential.https://github.com/r3d.helper\nosxkeychain",
          "credential.https://*.github.com.helper\nosxkeychain",
          "credential.https://*.helper\nosxkeychain",
          "credential.GitHub.COM.helper\nosxkeychain",
          "credential.github.com/r3dlex.helper\nosxkeychain",
          "credential.https://github.com.username\nosxkeychain",
          "credential.github.com.helper.extra\nosxkeychain",
          "extra.credential.github.com.helper\nosxkeychain",
          "other.helper\nosxkeychain",
        ].join("\0")}\0`,
      ),
    ]),
  );
  expect(unrelated.code).toBe(0);
});

test.each<[string, string, string]>([
  ["host-only pattern", "credential.github.com.helper\nstore\0", "store"],
  ["path-prefix pattern", "credential.https://github.com/r3dlex.helper\nstore\0", "store"],
  ["exact path pattern", "credential.https://github.com/r3dlex/superman.git.helper\nstore\0", "store"],
  ["multi-slash path prefix", "credential.https://github.com/r3dlex//.helper\nstore\0", "store"],
  ["trailing-label wildcard", "credential.https://github.*.helper\nosxkeychain\0", "osxkeychain"],
  ["empty URL pattern fails closed", "credential..helper\nosxkeychain\0", "osxkeychain"],
  [
    "invalid pattern cannot reset earlier helper",
    "credential.helper\nosxkeychain\0credential.https://[bad.helper\n\0",
    "osxkeychain",
  ],
  [
    "username-scoped empty value cannot reset earlier helper",
    "credential.helper\nosxkeychain\0credential.https://other@github.com.helper\n\0",
    "osxkeychain",
  ],
  [
    "password-scoped empty value cannot reset earlier helper",
    "credential.helper\nosxkeychain\0credential.https://:secret@github.com.helper\n\0",
    "osxkeychain",
  ],
  [
    "valueless entry fails closed instead of resetting",
    "credential.helper\nosxkeychain\0credential.helper\0",
    "osxkeychain, credential.helper",
  ],
  ["prefixed gh helper", "credential.helper\nfoo !gh auth git-credential\0", "foo !gh auth git-credential"],
  ["shell chaining on gh helper", "credential.helper\n!gh auth git-credential; id\0", "!gh auth git-credential; id"],
  ["newline injection in gh helper", "credential.helper\n!gh\nauth git-credential\0", "!gh\nauth git-credential"],
  ["unparseable pattern with non-empty helper fails closed", "credential.https://[bad.helper\nstore\0", "store"],
  [
    "empty-username authority reset cannot clear earlier helper",
    "credential.helper\nosxkeychain\0credential.https://@github.com.helper\n\0",
    "osxkeychain",
  ],
  [
    "query-scoped empty value cannot reset earlier helper",
    "credential.helper\nosxkeychain\0credential.https://github.com?x.helper\n\0",
    "osxkeychain",
  ],
  [
    "fragment-scoped empty value cannot reset earlier helper",
    "credential.helper\nosxkeychain\0credential.https://github.com#x.helper\n\0",
    "osxkeychain",
  ],
  [
    "percent-encoded path prefix matches push remote",
    "credential.https://github.com/%723dlex.helper\nosxkeychain\0",
    "osxkeychain",
  ],
  [
    "percent-encoded slash does not reset earlier helper",
    "credential.helper\nosxkeychain\0credential.https://github.com/r3dlex%2Fsuperman.git.helper\n\0",
    "osxkeychain",
  ],
  [
    "malformed percent-encoding with non-empty helper fails closed",
    "credential.https://github.com/%ZZ.helper\nosxkeychain\0",
    "osxkeychain",
  ],
  [
    "malformed percent-encoding empty value cannot reset earlier helper",
    "credential.helper\nosxkeychain\0credential.https://github.com/%ZZ.helper\n\0",
    "osxkeychain",
  ],
])("doctor refuses credential helper case: %s", async (_name, stdout, expected) => {
  const data = fixture();
  const result = await doctor(data, baseRoutes([helperRoute(stdout)]));
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`doctor: push remote origin uses credential helper ${expected}\n`);
});

test("doctor treats a git config failure reading credential helpers as exit 2", async () => {
  const data = fixture();
  const toolFail = await doctor(data, baseRoutes([helperRoute("", 2)]));
  expect(toolFail.code).toBe(2);
  expect(toolFail.stderr).toBe("doctor: cannot read git credential helpers\n");
});

test("doctor app mode refuses a botLogin listed in identity.approvers", async () => {
  const data = fixture();
  const config = JSON.parse(readFileSync(join(data.root, "superman.config.json"), "utf8")) as {
    identity: { approvers: string[] };
  };
  config.identity.approvers.push("r3dlex-superman-bot[bot]");
  writeFileSync(join(data.root, "superman.config.json"), JSON.stringify(config));
  const result = await doctor(
    data,
    baseRoutes([{ program: "gh", args: ["auth", "status"], stdout: "not logged in\n", code: 1 }]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("doctor: agent identity is an approver: r3dlex-superman-bot[bot]\n");
});

test("doctor refuses when the running executable differs from SUPERMAN_DENO_BIN and accepts a symlink", async () => {
  const data = fixture();
  const otherBin = join(data.root, "other-deno");
  writeFileSync(otherBin, "deno");

  const mismatched = await doctor(data, baseRoutes(), environment(data), fakeHttp(appRoutes()), otherBin);
  expect(mismatched.code).toBe(1);
  expect(mismatched.stderr).toBe(
    `doctor: deno executable ${otherBin} does not match SUPERMAN_DENO_BIN ${data.denoBin}\n`,
  );
  expect(JSON.parse(assertAndReadReceipt(mismatched.receipt ?? ""))).toMatchObject({ verdict: "fail" });

  const missingBin = join(data.root, "missing-deno");
  const missing = await doctor(data, baseRoutes(), environment(data), fakeHttp(appRoutes()), missingBin);
  expect(missing.code).toBe(1);
  expect(missing.stderr).toBe(
    `doctor: deno executable digest is missing\ndoctor: deno executable ${missingBin} does not match SUPERMAN_DENO_BIN ${data.denoBin}\n`,
  );

  const linkBin = join(data.root, "deno-link");
  symlinkSync(data.denoBin, linkBin);
  const linked = await doctor(data, baseRoutes(), environment(data), fakeHttp(appRoutes()), linkBin);
  expect(linked.code).toBe(0);
});

test("doctor reads all configured push URLs via --all and refuses a secondary pushurl", async () => {
  const data = fixture();
  const result = await doctor(
    data,
    baseRoutes([
      {
        program: "git",
        args: ["remote", "get-url", "--push", "--all", "origin"],
        stdout: "https://github.com/r3dlex/superman.git\nssh://git@github.com/r3dlex/superman.git\n",
      },
    ]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "doctor: push remote origin must use HTTPS without embedded credentials so Git authenticates with the agent token\n",
  );
});

test("parseHttpsRemoteUrl rejects bare carriage returns as well as newlines", () => {
  expect(
    parseHttpsRemoteUrl("https://github.com/r3dlex/superman.git\rhttps://github.com/other/repo.git"),
  ).toBeUndefined();
  expect(
    parseHttpsRemoteUrl("https://github.com/r3dlex/superman.git\nhttps://github.com/other/repo.git"),
  ).toBeUndefined();
  expect(parseHttpsRemoteUrl("https://github.com/r3dlex/superman.git")?.href).toBe(
    "https://github.com/r3dlex/superman.git",
  );
});

test("doctor parses tsrs --version output and matches all lock and tool-asset pins", async () => {
  const data = fixture();
  writeFileSync(
    join(data.root, "superman.lock.json"),
    JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools: {
        deno: "2.9.8",
        archgate: "0.61.0",
        tsrs: "0.20.1-ts7.1.0-beta",
        biome: "2.6.4",
        trivy: "0.76.1",
        pnpm: "12.16.1",
        node: "26",
      },
    }),
  );
  writeFileSync(
    join(data.root, ".superman", "ci", "tool-assets.json"),
    JSON.stringify({
      archgate: { version: "0.61.0" },
      trivy: { version: "0.76.1" },
      deno: {
        version: "2.9.8",
        [PLATFORM]: { binarySha256: sha("deno") },
        digests: [{ name: "entry", path: "src/main.ts", sha256: sha("export {};\n") }],
      },
    }),
  );
  const result = await doctor(
    data,
    baseRoutes([
      { program: "pnpm", args: ["--version"], stdout: "12.16.1\n" },
      { program: "archgate", args: ["--version"], stdout: "0.61.0\n" },
      {
        program: "tsrs",
        args: ["--version"],
        stdout: "Version 7.1.0-beta (tsrs 0.20.1-ts7.1.0-beta, microsoft/TypeScript@3e9236361fa9)\n",
      },
      { program: "biome", args: ["--version"], stdout: "Version: 2.6.4\n" },
    ]),
  );
  expect(result).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "", receipt: expect.any(String) });
  const receipt = JSON.parse(assertAndReadReceipt(result.receipt ?? "")) as {
    tools: Record<string, unknown>;
    results: { gate: string; status: string }[];
  };
  expect(receipt.tools).toMatchObject({
    pnpm: "12.16.1",
    archgate: "0.61.0",
    tsrs: "0.20.1-ts7.1.0-beta",
    biome: "2.6.4",
    trivy: "0.76.1",
    deno: "2.9.8",
  });
  expect(receipt.results).toContainEqual({ gate: "pins", status: "pass" });
  expect(receipt.results).toContainEqual({ gate: "tool-assets", status: "pass" });
});

test("doctor handles tsrs --version edge cases and rejects mismatches or spoofed labels", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.tsrs = "0.20.1-ts7.1.0-beta";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));

  for (const stdout of ["Version 7.1.0-beta (tsrs   0.20.1-ts7.1.0-beta)\n", "0.20.1-ts7.1.0-beta\n"]) {
    const ok = await doctor(data, baseRoutes([{ program: "tsrs", args: ["--version"], stdout }]));
    expect(ok.code, stdout).toBe(0);
    expect(JSON.parse(assertAndReadReceipt(ok.receipt ?? "")).tools).toMatchObject({ tsrs: "0.20.1-ts7.1.0-beta" });
  }

  for (const [stdout, expectedStderr] of [
    [
      "Version 7.1.0-beta (tsrs 0.20.0-ts7.1.0-beta, microsoft/TypeScript@3e9236361fa9)\n",
      "doctor: tsrs 0.20.0-ts7.1.0-beta does not match the lock pin 0.20.1-ts7.1.0-beta\n",
    ],
    [
      "Version 7.1.0-beta (nottsrs 0.20.1-ts7.1.0-beta)\n",
      "doctor: tsrs 7.1.0-beta does not match the lock pin 0.20.1-ts7.1.0-beta\n",
    ],
    ["Version 7.1.0-beta\n", "doctor: tsrs 7.1.0-beta does not match the lock pin 0.20.1-ts7.1.0-beta\n"],
    ["Version 7.1.0-beta (tsrs unknown, 0.20.1-ts7.1.0-beta)\n", "doctor: tsrs version is missing\n"],
  ] as const) {
    const bad = await doctor(data, baseRoutes([{ program: "tsrs", args: ["--version"], stdout }]));
    expect(bad.code, stdout).toBe(1);
    expect(bad.stderr, stdout).toBe(expectedStderr);
  }
});

test("doctor honors ARCHGATE_BIN and TRIVY_BIN overrides and falls back when empty", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.archgate = "0.61.0";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));

  const override = await doctor(
    data,
    baseRoutes([
      { program: "archgate", args: ["--version"], stdout: "0.43.0\n" },
      { program: "trivy", args: ["--version"], stdout: "Version: 0.1.0\n" },
      { program: "/custom/pinned-archgate-bin", args: ["--version"], stdout: "0.61.0\n" },
      { program: "/custom/pinned-trivy-bin", args: ["--version"], stdout: "Version: 0.76.1\n" },
    ]),
    environment(data, {
      ARCHGATE_BIN: "/custom/pinned-archgate-bin",
      TRIVY_BIN: "/custom/pinned-trivy-bin",
    }),
  );
  expect(override.code, override.stderr).toBe(0);
  expect(JSON.parse(assertAndReadReceipt(override.receipt ?? "")).tools).toMatchObject({
    archgate: "0.61.0",
    trivy: "0.76.1",
  });

  const emptyOverride = await doctor(
    data,
    baseRoutes([{ program: "archgate", args: ["--version"], stdout: "0.61.0\n" }]),
    environment(data, { ARCHGATE_BIN: "", TRIVY_BIN: "" }),
  );
  expect(emptyOverride.code, emptyOverride.stderr).toBe(0);
});

test("doctor refuses superman.lock.json vs tool-assets.json drift and omits vacuous tool-assets pass", async () => {
  const noOverlap = fixture();
  const baseResult = await doctor(noOverlap);
  expect(baseResult.code).toBe(0);
  const baseReceipt = JSON.parse(assertAndReadReceipt(baseResult.receipt ?? "")) as {
    results: { gate: string; status: string }[];
  };
  expect(baseReceipt.results.some((entry) => entry.gate === "tool-assets")).toBe(false);

  const denoDrift = fixture();
  const denoLock = JSON.parse(readFileSync(join(denoDrift.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  denoLock.tools.deno = "2.9.7";
  writeFileSync(join(denoDrift.root, "superman.lock.json"), JSON.stringify(denoLock));
  const denoResult = await doctor(denoDrift);
  expect(denoResult.code).toBe(1);
  expect(denoResult.stderr).toBe("doctor: deno lock pin 2.9.7 does not match tool-assets.json 2.9.8\n");
  const denoReceipt = JSON.parse(assertAndReadReceipt(denoResult.receipt ?? "")) as {
    results: { gate: string; status: string; reason?: string }[];
  };
  expect(denoReceipt.results).toContainEqual({
    gate: "tool-assets",
    status: "fail",
    reason: "deno lock pin 2.9.7 does not match tool-assets.json 2.9.8",
  });
  expect(denoReceipt.results).not.toContainEqual({ gate: "tool-assets", status: "pass" });

  const mixedDrift = fixture();
  writeFileSync(
    join(mixedDrift.root, "superman.lock.json"),
    JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools: { deno: "2.9.8", archgate: "0.61.0", trivy: "0.76.1", node: "26" },
    }),
  );
  writeFileSync(
    join(mixedDrift.root, ".superman", "ci", "tool-assets.json"),
    JSON.stringify({
      archgate: { version: "0.60.0" },
      trivy: { version: "0.76.0" },
      toString: { version: "1.0.0" },
      deno: {
        version: "2.9.8",
        [PLATFORM]: { binarySha256: sha("deno") },
        digests: [{ name: "entry", path: "src/main.ts", sha256: sha("export {};\n") }],
      },
    }),
  );
  const mixedResult = await doctor(
    mixedDrift,
    baseRoutes([{ program: "archgate", args: ["--version"], stdout: "0.61.0\n" }]),
  );
  expect(mixedResult.code).toBe(1);
  expect(mixedResult.stderr).toBe(
    [
      "doctor: archgate lock pin 0.61.0 does not match tool-assets.json 0.60.0",
      "doctor: trivy lock pin 0.76.1 does not match tool-assets.json 0.76.0",
      "",
    ].join("\n"),
  );
  const mixedReceipt = JSON.parse(assertAndReadReceipt(mixedResult.receipt ?? "")) as {
    results: { gate: string; status: string }[];
  };
  expect(mixedReceipt.results).not.toContainEqual({ gate: "tool-assets", status: "pass" });

  const protoOnly = fixture();
  writeFileSync(
    join(protoOnly.root, ".superman", "ci", "tool-assets.json"),
    JSON.stringify({
      toString: { version: "1.0.0" },
      deno: {
        version: "2.9.8",
        [PLATFORM]: { binarySha256: sha("deno") },
        digests: [{ name: "entry", path: "src/main.ts", sha256: sha("export {};\n") }],
      },
    }),
  );
  expect((await doctor(protoOnly)).code).toBe(0);
});

test("doctor refuses archgate npm shims on ARCHGATE_BIN and PATH while allowing synthetic scripts and native binaries", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.archgate = "0.63.0";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));

  const toolsDir = directory();
  const cjsShim = join(toolsDir, "lib", "node_modules", "archgate", "shims", "npm", "archgate.cjs");
  mkdirSync(join(toolsDir, "lib", "node_modules", "archgate", "shims", "npm"), { recursive: true });
  writeFileSync(cjsShim, "#!/usr/bin/env node\n", { mode: 0o755 });
  mkdirSync(join(toolsDir, "brew-bin"), { recursive: true });
  const brewLink = join(toolsDir, "brew-bin", "archgate");
  symlinkSync(cjsShim, brewLink);

  const pnpmDir = join(toolsDir, "pnpm-bin");
  mkdirSync(pnpmDir, { recursive: true });
  const pnpmShim = join(pnpmDir, "archgate");
  writeFileSync(
    pnpmShim,
    "#!/bin/sh\nexec node '../.pnpm/archgate@0.63.0/node_modules/archgate/shims/npm/archgate.cjs' \"$@\"\n",
    { mode: 0o755 },
  );

  const winShimDir = join(toolsDir, "win-bin");
  mkdirSync(winShimDir, { recursive: true });
  const winShim = join(winShimDir, "archgate");
  const winPrefix = "#!/bin/sh\n";
  const winRef = "SHIMS\\NPM\\ARCHGATE.CJS";
  writeFileSync(winShim, `${winPrefix}${" ".repeat(16_384 - winPrefix.length - winRef.length)}${winRef}`, {
    mode: 0o755,
  });

  const oversizedDir = join(toolsDir, "native-bin");
  mkdirSync(oversizedDir, { recursive: true });
  const oversizedBin = join(oversizedDir, "archgate");
  writeFileSync(oversizedBin, `${"x".repeat(16_385 - winRef.length)}${winRef}`, { mode: 0o755 });

  const syntheticDir = join(toolsDir, "fake-bin");
  mkdirSync(syntheticDir, { recursive: true });
  const syntheticBin = join(syntheticDir, "archgate");
  writeFileSync(syntheticBin, "#!/bin/sh\necho 0.63.0\n", { mode: 0o755 });

  const dirNamedArchgate = join(toolsDir, "dir-bin");
  mkdirSync(join(dirNamedArchgate, "archgate"), { recursive: true });

  const brokenDir = join(toolsDir, "broken-bin");
  mkdirSync(brokenDir, { recursive: true });
  const brokenLink = join(brokenDir, "archgate");
  symlinkSync(join(toolsDir, "does-not-exist", "archgate.cjs"), brokenLink);

  const brewHost = fakeHost(baseRoutes(), data.denoBin);
  const brewResult = await run(["doctor"], {
    cwd: data.root,
    host: brewHost.host,
    env: environment(data, { ARCHGATE_BIN: `  ${brewLink}  ` }),
    http: fakeHttp(appRoutes()).http,
    now: () => now,
  });
  expect(brewResult.code).toBe(2);
  expect(brewResult.stderr).toBe(
    `doctor: archgate resolves to npm shim ${realpathSync(cjsShim)}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)\n`,
  );
  expect(brewHost.calls.some((call) => call.program.includes("archgate"))).toBe(false);

  const pathShimHost = fakeHost(baseRoutes(), data.denoBin);
  const pathShimResult = await run(["doctor"], {
    cwd: data.root,
    host: pathShimHost.host,
    env: environment(data, {
      ARCHGATE_BIN: "   ",
      PATH: `${delimiter}${dirNamedArchgate}${delimiter}${pnpmDir}`,
    }),
    http: fakeHttp(appRoutes()).http,
    now: () => now,
  });
  expect(pathShimResult.code).toBe(2);
  expect(pathShimResult.stderr).toBe(
    `doctor: archgate resolves to npm shim ${realpathSync(pnpmShim)}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)\n`,
  );
  expect(pathShimHost.calls.some((call) => call.program.includes("archgate"))).toBe(false);

  const winShimResult = await doctor(
    data,
    baseRoutes([{ program: winShim, args: ["--version"], stdout: "0.63.0\n" }]),
    environment(data, { ARCHGATE_BIN: winShim }),
  );
  expect(winShimResult.code).toBe(2);
  expect(winShimResult.stderr).toBe(
    `doctor: archgate resolves to npm shim ${realpathSync(winShim)}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)\n`,
  );

  const oversizedResult = await doctor(
    data,
    baseRoutes([{ program: oversizedBin, args: ["--version"], stdout: "0.63.0\n" }]),
    environment(data, { ARCHGATE_BIN: oversizedBin }),
  );
  expect(oversizedResult.code, oversizedResult.stderr).toBe(0);

  const syntheticResult = await doctor(
    data,
    baseRoutes([{ program: syntheticBin, args: ["--version"], stdout: "0.63.0\n" }]),
    environment(data, { ARCHGATE_BIN: syntheticBin }),
  );
  expect(syntheticResult.code, syntheticResult.stderr).toBe(0);

  const brokenResult = await doctor(
    data,
    baseRoutes([{ program: brokenLink, args: ["--version"], missing: true }]),
    environment(data, { ARCHGATE_BIN: brokenLink }),
  );
  expect(brokenResult.code).toBe(2);
  expect(brokenResult.stderr).toBe("doctor: archgate is not installed\n");

  const dirResult = await doctor(
    data,
    baseRoutes([{ program: join(dirNamedArchgate, "archgate"), args: ["--version"], missing: true }]),
    environment(data, { ARCHGATE_BIN: join(dirNamedArchgate, "archgate") }),
  );
  expect(dirResult.code).toBe(2);
  expect(dirResult.stderr).toBe("doctor: archgate is not installed\n");

  const nonArchgateData = fixture();
  const nonArchgateLock = JSON.parse(readFileSync(join(nonArchgateData.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  nonArchgateLock.tools.biome = "2.6.11";
  writeFileSync(join(nonArchgateData.root, "superman.lock.json"), JSON.stringify(nonArchgateLock));
  const nonArchgateDir = directory();
  writeFileSync(
    join(nonArchgateDir, "biome"),
    "#!/bin/sh\n# cmd-shim-target=../.pnpm/archgate@0.63.0/node_modules/archgate/shims/npm/archgate.cjs\n",
    { mode: 0o755 },
  );
  const nonArchgateResult = await doctor(
    nonArchgateData,
    baseRoutes([{ program: "biome", args: ["--version"], stdout: "Version: 2.6.11\n" }]),
    environment(nonArchgateData, { PATH: nonArchgateDir }),
  );
  expect(nonArchgateResult.code, nonArchgateResult.stderr).toBe(0);
});

test("doctor pinned tool --version failures include resolved path and errno, timeout, signal, or exit code", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.tsrs = "7.1.0";
  lock.tools.biome = "2.6.11";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));

  const binDir = directory();
  const tsrsPath = join(binDir, "tsrs");
  writeFileSync(tsrsPath, "not-an-executable", { mode: 0o755 });

  const enoexecRes = await doctor(
    data,
    baseRoutes([
      {
        program: "tsrs",
        args: ["--version"],
        throwError: Object.assign(new Error("spawn ENOEXEC"), { code: "ENOEXEC" }),
      },
      { program: "biome", args: ["--version"], signal: "SIGKILL" },
    ]),
    environment(data, { PATH: binDir }),
  );
  expect(enoexecRes.code).toBe(2);
  expect(enoexecRes.stderr).toBe(
    `doctor: tsrs --version failed (${tsrsPath}: ENOEXEC)\ndoctor: biome --version failed (biome: signal SIGKILL)\n`,
  );

  const msgErrRes = await doctor(
    data,
    baseRoutes([
      { program: "tsrs", args: ["--version"], throwError: new Error("exec format failed") },
      { program: "biome", args: ["--version"], throwError: "raw-spawn-error" },
    ]),
    environment(data, { PATH: binDir }),
  );
  expect(msgErrRes.code).toBe(2);
  expect(msgErrRes.stderr).toBe(
    `doctor: tsrs --version failed (${tsrsPath}: exec format failed)\ndoctor: biome --version failed (biome: raw-spawn-error)\n`,
  );

  vi.useFakeTimers();
  try {
    const pending = doctor(
      data,
      baseRoutes([
        { program: "tsrs", args: ["--version"], hang: true },
        { program: "biome", args: ["--version"], stdout: "Version: 2.6.11\n" },
      ]),
      environment(data, { PATH: binDir }),
    );
    await vi.advanceTimersByTimeAsync(35_000);
    const timedOut = await pending;
    expect(timedOut.code).toBe(2);
    expect(timedOut.stderr).toBe(`doctor: tsrs --version failed (${tsrsPath}: ETIMEDOUT)\n`);
  } finally {
    vi.useRealTimers();
  }

  const emptyPathSegData = fixture();
  const emptyPathSegLock = JSON.parse(readFileSync(join(emptyPathSegData.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  emptyPathSegLock.tools.archgate = "0.63.0";
  writeFileSync(join(emptyPathSegData.root, "superman.lock.json"), JSON.stringify(emptyPathSegLock));
  const pkgPath = join(binDir, "package.json");
  writeFileSync(pkgPath, "{}\n", { mode: 0o644 });
  const emptyPathSegRes = await doctor(
    emptyPathSegData,
    baseRoutes([{ program: "package.json", args: ["--version"], code: 1 }]),
    environment(emptyPathSegData, { ARCHGATE_BIN: "package.json", PATH: `${delimiter}${binDir}` }),
  );
  expect(emptyPathSegRes.code).toBe(2);
  expect(emptyPathSegRes.stderr).toBe(`doctor: archgate --version failed (${pkgPath}: exit 1)\n`);
});

test("doctor handles unreadable PATH dirs, symlink loops, execute-only binaries, non-executable PATH shadowing, and cwd-relative commands", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.archgate = "0.63.0";
  lock.tools.tsrs = "7.1.0";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));

  const toolsDir = directory();
  const blockedDir = join(toolsDir, "blocked-dir");
  mkdirSync(blockedDir, { recursive: true });
  const shimDir = join(toolsDir, "shim-dir");
  mkdirSync(shimDir, { recursive: true });
  const shimPath = join(shimDir, "archgate");
  writeFileSync(
    shimPath,
    "#!/bin/sh\n# cmd-shim-target=../.pnpm/archgate@0.63.0/node_modules/archgate/shims/npm/archgate.cjs\n",
    { mode: 0o755 },
  );
  const nonExecDir = join(toolsDir, "non-exec-dir");
  mkdirSync(nonExecDir, { recursive: true });
  const nonExecArchgate = join(nonExecDir, "archgate");
  writeFileSync(nonExecArchgate, "#!/bin/sh\necho 0.63.0\n", { mode: 0o644 });
  const nonExecTsrs1 = join(nonExecDir, "tsrs");
  writeFileSync(nonExecTsrs1, "not-exec-1", { mode: 0o644 });
  const nonExecDir2 = join(toolsDir, "non-exec-dir-2");
  mkdirSync(nonExecDir2, { recursive: true });
  writeFileSync(join(nonExecDir2, "tsrs"), "not-exec-2", { mode: 0o644 });

  const loopA = join(toolsDir, "loop-a");
  const loopB = join(toolsDir, "loop-b");
  symlinkSync(loopB, loopA);
  symlinkSync(loopA, loopB);

  const execOnlyBin = join(toolsDir, "exec-only-archgate");
  writeFileSync(execOnlyBin, "#!/bin/sh\necho 0.63.0\n", { mode: 0o111 });

  const relDir = join(data.root, "rel-bin");
  mkdirSync(relDir, { recursive: true });
  const relShim = join(relDir, "archgate-shim");
  writeFileSync(
    relShim,
    "#!/bin/sh\n# cmd-shim-target=../.pnpm/archgate@0.63.0/node_modules/archgate/shims/npm/archgate.cjs\n",
    { mode: 0o755 },
  );
  const relTool = join(relDir, "archgate-fail");
  writeFileSync(relTool, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const backslashTool = join(data.root, "sub\\archgate");
  writeFileSync(backslashTool, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  chmodSync(blockedDir, 0o000);
  try {
    const shadowedShimRes = await doctor(
      data,
      baseRoutes([{ program: "tsrs", args: ["--version"], code: 1 }]),
      environment(data, {
        PATH: `${blockedDir}${delimiter}${nonExecDir}${delimiter}${nonExecDir2}${delimiter}${shimDir}`,
      }),
    );
    expect(shadowedShimRes.code).toBe(2);
    expect(shadowedShimRes.stderr).toContain(
      `doctor: archgate resolves to npm shim ${realpathSync(shimPath)}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)`,
    );
    expect(shadowedShimRes.stderr).toContain(`doctor: tsrs --version failed (${nonExecTsrs1}: exit 1)`);

    const loopRes = await doctor(
      data,
      baseRoutes([
        { program: loopA, args: ["--version"], throwError: Object.assign(new Error("ELOOP"), { code: "ELOOP" }) },
        { program: "tsrs", args: ["--version"], stdout: "tsrs 7.1.0\n" },
      ]),
      environment(data, { ARCHGATE_BIN: loopA, PATH: blockedDir }),
    );
    expect(loopRes.code).toBe(2);
    expect(loopRes.stderr).toBe(`doctor: archgate --version failed (${loopA}: ELOOP)\n`);

    const execOnlyRes = await doctor(
      data,
      baseRoutes([
        { program: execOnlyBin, args: ["--version"], stdout: "0.63.0\n" },
        { program: "tsrs", args: ["--version"], stdout: "tsrs 7.1.0\n" },
      ]),
      environment(data, { ARCHGATE_BIN: execOnlyBin }),
    );
    expect(execOnlyRes.code, execOnlyRes.stderr).toBe(0);

    const relShimRes = await doctor(
      data,
      baseRoutes([{ program: "tsrs", args: ["--version"], stdout: "tsrs 7.1.0\n" }]),
      environment(data, { ARCHGATE_BIN: "./rel-bin/archgate-shim", PATH: "" }),
    );
    expect(relShimRes.code).toBe(2);
    expect(relShimRes.stderr).toBe(
      `doctor: archgate resolves to npm shim ${realpathSync(relShim)}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)\n`,
    );

    const relFailRes = await doctor(
      data,
      baseRoutes([
        { program: "./rel-bin/archgate-fail", args: ["--version"], code: 1 },
        { program: "tsrs", args: ["--version"], stdout: "tsrs 7.1.0\n" },
      ]),
      environment(data, { ARCHGATE_BIN: "./rel-bin/archgate-fail", PATH: "" }),
    );
    expect(relFailRes.code).toBe(2);
    expect(relFailRes.stderr).toBe(`doctor: archgate --version failed (${relTool}: exit 1)\n`);

    const backslashRes = await doctor(
      data,
      baseRoutes([
        { program: "sub\\archgate", args: ["--version"], code: 1 },
        { program: "tsrs", args: ["--version"], stdout: "tsrs 7.1.0\n" },
      ]),
      environment(data, { ARCHGATE_BIN: "sub\\archgate", PATH: "" }),
    );
    expect(backslashRes.code).toBe(2);
    expect(backslashRes.stderr).toBe(`doctor: archgate --version failed (${backslashTool}: exit 1)\n`);
  } finally {
    chmodSync(blockedDir, 0o755);
    chmodSync(execOnlyBin, 0o644);
  }
});

test("doctor reports reviewed unmeasured declaration for enabled: false and preserves legacy skip for absent gates.mutation", async () => {
  const leg = `${process.platform}-${process.arch}`;
  const unmeasured = fixture();
  const cfgPath = join(unmeasured.root, "superman.config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { gates: Record<string, unknown> };
  cfg.gates.mutation = {
    enabled: false,
    engines: [{ language: "python", status: "n/a", reason: "no python mutation engine yet" }],
  };
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
  const missingRes = await doctor(unmeasured, baseRoutes(), environment(unmeasured));
  expect(missingRes.code).toBe(1);
  expect(missingRes.stderr).toContain(".superman/ci/bootstrap.json");

  mkdirSync(join(unmeasured.root, ".superman", "ci"), { recursive: true });
  writeFileSync(
    join(unmeasured.root, ".superman", "ci", "bootstrap.json"),
    JSON.stringify({
      version: 1,
      declarations: (["pre-pr", "ci", "nightly"] as const).flatMap((stage) => [
        { gate: "G5", stage, leg, status: "n/a", reason: "declared unmeasured (gate1.md#1)" },
        { gate: "G6", stage, leg, status: "n/a", reason: "declared unmeasured (gate1.md#1)" },
      ]),
    }),
  );
  const okRes = await doctor(unmeasured, baseRoutes(), environment(unmeasured));
  expect(okRes.code, okRes.stderr).toBe(0);
  expect(okRes.stdout).toContain("declared unmeasured");

  const absent = fixture();
  const absentCfgPath = join(absent.root, "superman.config.json");
  const absentCfg = JSON.parse(readFileSync(absentCfgPath, "utf8")) as { gates: Record<string, unknown> };
  delete absentCfg.gates.mutation;
  writeFileSync(absentCfgPath, `${JSON.stringify(absentCfg, null, 2)}\n`);
  const absentRes = await doctor(absent, baseRoutes(), environment(absent));
  expect(absentRes.code, absentRes.stderr).toBe(0);
  expect(absentRes.stdout).not.toContain("declared unmeasured");
  const absentReceipt = JSON.parse(readFileSync(absentRes.receipt as string, "utf8")) as {
    results: { gate: string }[];
  };
  expect(absentReceipt.results.some((r) => r.gate === "mutation-engines")).toBe(false);
});

const CI_NA_REASON = "agent-only preflight check skipped in GitHub Actions CI (spec §8.5/§9.3)";
const CI_APP_KEY_FORBIDDEN = "GitHub App private key must not be present in CI jobs (spec §8.5/§9.3)";

test("in GitHub Actions CI without SUPERMAN_APP_KEY_PATH, doctor records auth/push/identity as n/a and still runs CI checks", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.pnpm = "12.29.0";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));

  const host = fakeHost(
    [
      { program: "gh", args: ["auth", "status"], missing: true },
      ...pushUrlRoutes({ stdout: "", code: 1 }),
      { program: "git", args: ["config", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"], code: 1 },
      { program: "pnpm", args: ["--version"], stdout: "12.29.0\n" },
      { program: "trivy", args: ["--version"], stdout: "Version: 0.76.1\n" },
      { program: "deno", args: ["--version"], stdout: DENO_VERSION },
      { program: "deno", startsWith: "eval", stdout: '{"main":"file:///tmp/$deno$eval.mts","exec":"/opt/deno"}\n' },
      { program: "node", args: ["--version"], stdout: "v26.0.0\n" },
      { program: "node", args: ["-p", "typeof Deno"], stdout: "undefined\n" },
      { program: "git", args: ["rev-parse", "--git-path", "superman/receipts"], stdout: ".git/superman/receipts\n" },
      { program: "git", args: ["rev-parse", "--path-format=absolute", "--git-common-dir"], stdout: ".git\n" },
      { program: "git", args: ["rev-parse", "HEAD"], stdout: `${"a".repeat(40)}\n` },
    ],
    data.denoBin,
  );
  const http = fakeHttp({});
  const ciEnv = environment(data, { GITHUB_ACTIONS: "true", SUPERMAN_APP_KEY_PATH: undefined });
  const result = await run(["doctor"], {
    cwd: data.root,
    host: host.host,
    env: ciEnv,
    http: http.http,
    now: () => now,
  });

  expect(result).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "", receipt: expect.any(String) });
  expect(host.calls.some((call) => call.program === "gh")).toBe(false);
  expect(host.calls.some((call) => call.program === "git" && call.args[0] === "remote")).toBe(false);
  expect(http.calls).toEqual([]);
  const receipt = JSON.parse(assertAndReadReceipt(result.receipt ?? "")) as {
    verdict: string;
    results: { gate: string; status: string; reason?: string }[];
  };
  expect(receipt.verdict).toBe("pass");
  expect(receipt.results).toEqual(
    expect.arrayContaining([
      { gate: "config", status: "pass" },
      { gate: "tsrs", status: "pass" },
      { gate: "archgate", status: "pass" },
      { gate: "auth-status", status: "n/a", reason: CI_NA_REASON },
      { gate: "push-remote", status: "n/a", reason: CI_NA_REASON },
      { gate: "push-credential", status: "n/a", reason: CI_NA_REASON },
      { gate: "identity", status: "n/a", reason: CI_NA_REASON },
      { gate: "lock", status: "pass" },
      { gate: "pins", status: "pass" },
      { gate: "trivy", status: "pass" },
      { gate: "runtime", status: "pass" },
    ]),
  );
});

test("in GitHub Actions CI without SUPERMAN_APP_KEY_PATH, doctor still fails on TSRS_FAST, ARCHGATE_TELEMETRY, pins, and runtime mismatches", async () => {
  const data = fixture();
  const lock = JSON.parse(readFileSync(join(data.root, "superman.lock.json"), "utf8")) as {
    tools: Record<string, string>;
  };
  lock.tools.pnpm = "12.29.0";
  writeFileSync(join(data.root, "superman.lock.json"), JSON.stringify(lock));

  const badCi = await run(["doctor"], {
    cwd: data.root,
    host: fakeHost(
      [
        { program: "pnpm", args: ["--version"], stdout: "12.28.0\n" },
        { program: "trivy", args: ["--version"], stdout: "Version: 0.76.1\n" },
        {
          program: "deno",
          args: ["--version"],
          stdout: "deno 2.9.7 (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n",
        },
        { program: "deno", startsWith: "eval", stdout: '{"main":"file:///tmp/$deno$eval.mts","exec":"/opt/deno"}\n' },
        { program: "node", args: ["--version"], stdout: "v26.0.0\n" },
        { program: "node", args: ["-p", "typeof Deno"], stdout: "undefined\n" },
        { program: "git", args: ["rev-parse", "--git-path", "superman/receipts"], stdout: ".git/superman/receipts\n" },
        { program: "git", args: ["rev-parse", "--path-format=absolute", "--git-common-dir"], stdout: ".git\n" },
        { program: "git", args: ["rev-parse", "HEAD"], stdout: `${"a".repeat(40)}\n` },
      ],
      data.denoBin,
    ).host,
    env: environment(data, {
      GITHUB_ACTIONS: "true",
      SUPERMAN_APP_KEY_PATH: undefined,
      TSRS_FAST: "1",
      ARCHGATE_TELEMETRY: "1",
    }),
    http: fakeHttp({}).http,
    now: () => now,
  });
  expect(badCi.code).toBe(1);
  expect(badCi.stderr).toContain("doctor: TSRS_FAST is set; the pinned tsrs run is not reproducible\n");
  expect(badCi.stderr).toContain('doctor: ARCHGATE_TELEMETRY is "1"; expected "0"\n');
  expect(badCi.stderr).toContain("doctor: pnpm 12.28.0 does not match the lock pin 12.29.0\n");
  expect(badCi.stderr).toContain("doctor: deno version is 2.9.7, expected 2.9.8\n");
});

test("in GitHub Actions CI with SUPERMAN_APP_KEY_PATH set, doctor fails closed on identity", async () => {
  const data = fixture();
  const http = fakeHttp(appRoutes());
  const result = await doctor(data, baseRoutes(), environment(data, { GITHUB_ACTIONS: "true" }), http);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`doctor: ${CI_APP_KEY_FORBIDDEN}\n`);
  expect(http.calls).toEqual([]);
  const receipt = JSON.parse(assertAndReadReceipt(result.receipt ?? "")) as {
    verdict: string;
    results: { gate: string; status: string; reason?: string }[];
  };
  expect(receipt.verdict).toBe("fail");
  expect(receipt.results).toEqual(
    expect.arrayContaining([
      { gate: "auth-status", status: "n/a", reason: CI_NA_REASON },
      { gate: "push-remote", status: "n/a", reason: CI_NA_REASON },
      { gate: "push-credential", status: "n/a", reason: CI_NA_REASON },
      { gate: "identity", status: "fail", reason: CI_APP_KEY_FORBIDDEN },
    ]),
  );
});

test("outside GitHub Actions CI, doctor still requires SUPERMAN_APP_KEY_PATH, gh auth status, and push credentials and refuses approvers", async () => {
  const data = fixture();
  for (const githubActions of [undefined, "false"]) {
    const noKey = await doctor(
      data,
      baseRoutes(),
      environment(data, { GITHUB_ACTIONS: githubActions, SUPERMAN_APP_KEY_PATH: undefined }),
    );
    expect(noKey.code).toBe(1);
    expect(noKey.stderr).toBe("doctor: SUPERMAN_APP_KEY_PATH is not set\n");

    const approverAuth = await doctor(
      data,
      baseRoutes([
        {
          program: "gh",
          args: ["auth", "status"],
          stdout: "github.com\n  ✓ Logged in to github.com account br4vesirrobin\n",
        },
      ]),
      environment(data, { GITHUB_ACTIONS: githubActions }),
    );
    expect(approverAuth.code).toBe(1);
    expect(approverAuth.stderr).toBe("doctor: gh auth status names an approver: br4vesirrobin\n");

    const badCred = await doctor(
      data,
      baseRoutes([helperRoute("credential.helper\nosxkeychain\0")]),
      environment(data, { GITHUB_ACTIONS: githubActions }),
    );
    expect(badCred.code).toBe(1);
    expect(badCred.stderr).toBe("doctor: push remote origin uses credential helper osxkeychain\n");
  }
});

test("local app-mode doctor records auth-status pass, exits 2 when gh is missing, checks key before token, and rethrows unexpected errors", async () => {
  const data = fixture();
  const appOk = await doctor(data);
  const appReceipt = JSON.parse(assertAndReadReceipt(appOk.receipt ?? "")) as {
    results: { gate: string; status: string }[];
  };
  expect(appReceipt.results).toContainEqual({ gate: "auth-status", status: "pass" });

  const missingGh = await doctor(data, baseRoutes([{ program: "gh", args: ["auth", "status"], missing: true }]));
  expect(missingGh.code).toBe(2);
  expect(missingGh.stderr).toBe("doctor: gh is not installed\n");

  const approverNoKey = fixture();
  const cfg = JSON.parse(readFileSync(join(approverNoKey.root, "superman.config.json"), "utf8")) as {
    identity: { approvers: string[] };
  };
  cfg.identity.approvers.push("r3dlex-superman-bot[bot]");
  writeFileSync(join(approverNoKey.root, "superman.config.json"), JSON.stringify(cfg));
  const keyFirst = await doctor(
    approverNoKey,
    baseRoutes([{ program: "gh", args: ["auth", "status"], stdout: "not logged in\n", code: 1 }]),
    environment(approverNoKey, { SUPERMAN_APP_KEY_PATH: undefined }),
  );
  expect(keyFirst.code).toBe(1);
  expect(keyFirst.stderr).toBe("doctor: SUPERMAN_APP_KEY_PATH is not set\n");

  const explodingHttp: Http = async () => ({
    status: 200,
    text: async () => {
      throw new Error("unexpected stream error");
    },
  });
  const exploded = await doctor(data, baseRoutes(), environment(data), { http: explodingHttp, calls: [] });
  expect(exploded).toEqual({ code: 2, stdout: "", stderr: "doctor: tool failure\n" });
});

test("local machine-user doctor records identity and scopes passes, refuses nonzero /user with valid body, and requires both repo and workflow scopes", async () => {
  const machine = fixture(machineAgent);
  const machineOk = await doctor(machine, machineRoutes(), machineEnvironment(machine), fakeHttp({}));
  const machineReceipt = JSON.parse(assertAndReadReceipt(machineOk.receipt ?? "")) as {
    results: { gate: string; status: string }[];
  };
  expect(machineReceipt.results).toEqual(
    expect.arrayContaining([
      { gate: "identity", status: "pass" },
      { gate: "scopes", status: "pass" },
      { gate: "permission", status: "pass" },
    ]),
  );

  const nonZeroWithBody = await doctor(
    machine,
    machineRoutes([{ program: "gh", args: ["api", "/user"], stdout: '{"login":"r3dlex-bot"}\n', code: 1 }]),
    machineEnvironment(machine),
    fakeHttp({}),
  );
  expect(nonZeroWithBody.code).toBe(2);
  expect(nonZeroWithBody.stderr).toBe("doctor: identity check failed\n");

  for (const singleScope of ["repo", "workflow"]) {
    const partial = await doctor(
      machine,
      machineRoutes([
        {
          program: "gh",
          args: ["auth", "status"],
          stdout: `github.com\n  ✓ Logged in to github.com account r3dlex-bot\n  - Token scopes: '${singleScope}'\n`,
        },
      ]),
      machineEnvironment(machine),
      fakeHttp({}),
    );
    expect(partial.code).toBe(1);
    expect(partial.stderr).toBe(`doctor: machine-user token lacks the repo/workflow scopes: ${singleScope}\n`);
  }
});
