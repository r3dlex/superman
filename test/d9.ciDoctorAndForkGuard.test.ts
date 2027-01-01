import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { runDoctor } from "../src/doctor.ts";
import type { ExecHost } from "../src/exec.ts";
import type { Http, HttpRequest } from "../src/identity.ts";
import { type CiProfile, ciTemplate } from "../src/templates/ci.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const VALID_CONFIG = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const FIXED_NOW = 1_700_000_000_000;
const PLATFORM = `${process.platform}-${process.arch}`;
const DENO_STDOUT = `deno ${DENO_VERSION} (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n`;
const CI_NA_REASON = "agent-only preflight check skipped in GitHub Actions CI (spec §8.5/§9.3)";
const CI_APP_KEY_FORBIDDEN = "GitHub App private key must not be present in CI jobs (spec §8.5/§9.3)";
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

type RepoFixture = { root: string; key: string; denoBin: string };

function makeRepoFixture(agent?: Record<string, unknown>): RepoFixture {
  const root = mkdtempSync(join(tmpdir(), "superman-d9-doctor-"));
  tempDirs.push(root);
  const config = JSON.parse(VALID_CONFIG) as Record<string, unknown>;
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
      tools: { pnpm: "12.29.0", trivy: "0.77.0", node: "26" },
    }),
  );
  mkdirSync(join(root, ".superman", "ci"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export {};\n");
  writeFileSync(
    join(root, ".superman", "ci", "tool-assets.json"),
    JSON.stringify({
      deno: {
        version: DENO_VERSION,
        [PLATFORM]: { binarySha256: sha256("deno") },
        digests: [{ name: "entry", path: "src/main.ts", sha256: sha256("export {};\n") }],
      },
    }),
  );
  const denoBin = join(root, "deno");
  writeFileSync(denoBin, "deno");
  const key = join(root, "app.pem");
  writeFileSync(key, privateKey);
  chmodSync(key, 0o600);
  return { root, key, denoBin };
}

type FakeRoute = {
  program: string;
  args?: string[];
  startsWith?: string;
  stdout?: string;
  stderr?: string;
  code?: number;
  missing?: boolean;
};

function makeFakeHost(
  routes: FakeRoute[],
  execPath: string,
): {
  host: ExecHost;
  calls: { program: string; args: string[] }[];
} {
  const calls: { program: string; args: string[] }[] = [];
  const stream = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (text) controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly route: FakeRoute;
    constructor(program: string, options: { args: string[] }) {
      calls.push({ program, args: options.args });
      const matched = routes.findLast(
        (entry) =>
          (entry.program === program || program.endsWith(`/${entry.program}`)) &&
          (entry.args === undefined || entry.args.join("\u0000") === options.args.join("\u0000")) &&
          (entry.startsWith === undefined || options.args.join(" ").startsWith(entry.startsWith)),
      );
      if (!matched) throw new Error(`unexpected ${program} ${options.args.join(" ")}`);
      if (matched.missing) throw Object.assign(new Error(`missing ${program}`), { name: "NotFound" });
      this.route = matched;
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.route.stdout ?? ""),
        stderr: stream(this.route.stderr ?? ""),
        status: Promise.resolve({ code: this.route.code ?? 0, signal: null }),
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

function makeFakeHttp(routes: Record<string, { status?: number; body: unknown }> = {}): {
  http: Http;
  calls: { url: string; init: HttpRequest }[];
} {
  const calls: { url: string; init: HttpRequest }[] = [];
  const http: Http = async (url, init) => {
    calls.push({ url, init });
    const entry = routes[url];
    if (!entry) return { status: 404, text: async () => JSON.stringify({ message: "not found" }) };
    return { status: entry.status ?? 200, text: async () => JSON.stringify(entry.body) };
  };
  return { http, calls };
}

function ciToolRoutes(overrides: FakeRoute[] = []): FakeRoute[] {
  return [
    { program: "gh", args: ["auth", "status"], missing: true },
    { program: "git", args: ["remote", "get-url", "--push", "--all", "origin"], stdout: "", code: 1 },
    { program: "git", args: ["config", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"], code: 1 },
    { program: "pnpm", args: ["--version"], stdout: "12.29.0\n" },
    { program: "trivy", args: ["--version"], stdout: "Version: 0.77.0\n" },
    { program: "deno", args: ["--version"], stdout: DENO_STDOUT },
    { program: "deno", startsWith: "eval", stdout: '{"main":"file:///tmp/$deno$eval.mts","exec":"/opt/deno"}\n' },
    { program: "node", args: ["--version"], stdout: "v26.0.0\n" },
    { program: "node", args: ["-p", "typeof Deno"], stdout: "undefined\n" },
    { program: "git", args: ["rev-parse", "--git-path", "superman/receipts"], stdout: ".git/superman/receipts\n" },
    { program: "git", args: ["rev-parse", "--path-format=absolute", "--git-common-dir"], stdout: ".git\n" },
    { program: "git", args: ["rev-parse", "HEAD"], stdout: `${"b".repeat(40)}\n` },
    ...overrides,
  ];
}

function sampleCiProfile(): CiProfile {
  const lockTools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const base = {
    os: "linux" as const,
    arch: "x64" as const,
    runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    runnerGroup: "r3dlex-org/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2027-01-01", host: "runner", tools: lockTools },
    tools: lockTools,
  };
  return {
    version: 1,
    repository: "r3dlex/rea-crabify",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: [
      { ...base, id: "macos-arm64", check: "gates (macos-15)", os: "macos", arch: "arm64" },
      { ...base, id: "linux-x64", check: "gates (ubuntu-24.04)" },
      { ...base, id: "linux-arm64", check: "gates (ubuntu-24.04-arm)", arch: "arm64" },
    ],
    mutationEngines: [
      {
        language: "rust",
        tool: "cargo-mutants",
        scope: ["src/**/*.rs"],
        options: [],
        leg: "linux-x64",
        normalLane: { budget: 25, p95TargetSeconds: 30, hardSeconds: 90 },
      },
      {
        language: "elixir",
        tool: "muex",
        scope: ["lib/**/*.ex"],
        options: [],
        leg: "linux-arm64",
        normalLane: { budget: 25, p95TargetSeconds: 30, hardSeconds: 90 },
      },
    ],
  };
}

test("D9: runDoctor in GITHUB_ACTIONS=true passes without App key, gh auth, or push credentials while running CI checks", async () => {
  for (const agent of [undefined, { mode: "machine-user", login: "r3dlex-bot" }]) {
    const fx = makeRepoFixture(agent);
    for (const emptyKey of [undefined, ""]) {
      const host = makeFakeHost(ciToolRoutes(), fx.denoBin);
      const http = makeFakeHttp();
      const res = await runDoctor({
        cwd: fx.root,
        host: host.host,
        env: {
          GITHUB_ACTIONS: "true",
          SUPERMAN_APP_KEY_PATH: emptyKey,
          ARCHGATE_TELEMETRY: "0",
          SUPERMAN_DENO_BIN: fx.denoBin,
          SUPERMAN_NODE_BIN: "node",
          PATH: "/bin",
        },
        http: http.http,
        now: () => FIXED_NOW,
      });
      expect(res).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "", receipt: expect.any(String) });
      expect(host.calls.some((call) => call.program === "gh")).toBe(false);
      expect(host.calls.some((call) => call.program === "git" && call.args[0] === "remote")).toBe(false);
      expect(host.calls.some((call) => call.program === "git" && call.args[0] === "config")).toBe(false);
      expect(http.calls).toEqual([]);
      const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
        verdict: string;
        results: { gate: string; status: string; reason?: string }[];
      };
      expect(receipt.verdict).toBe("pass");
      expect(receipt.results).toEqual(
        expect.arrayContaining([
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
    }
  }
});

test("D9: runDoctor in GITHUB_ACTIONS=true still blocks on lock, pins, ARCHGATE_TELEMETRY, TSRS_FAST, and runtime failures", async () => {
  const fx = makeRepoFixture();
  rmSync(join(fx.root, "superman.lock.json"));
  const missingLock = await runDoctor({
    cwd: fx.root,
    host: makeFakeHost(ciToolRoutes(), fx.denoBin).host,
    env: {
      GITHUB_ACTIONS: "true",
      ARCHGATE_TELEMETRY: "1",
      TSRS_FAST: "1",
      SUPERMAN_DENO_BIN: fx.denoBin,
      SUPERMAN_NODE_BIN: "node",
      PATH: "/bin",
    },
    http: makeFakeHttp().http,
    now: () => FIXED_NOW,
  });
  expect(missingLock.code).toBe(1);
  expect(missingLock.stderr).toContain("doctor: TSRS_FAST is set; the pinned tsrs run is not reproducible\n");
  expect(missingLock.stderr).toContain('doctor: ARCHGATE_TELEMETRY is "1"; expected "0"\n');
  expect(missingLock.stderr).toContain("doctor: superman.lock.json: not found\n");

  const fxPins = makeRepoFixture();
  const badPinsAndRuntime = await runDoctor({
    cwd: fxPins.root,
    host: makeFakeHost(
      ciToolRoutes([
        { program: "pnpm", args: ["--version"], stdout: "12.20.0\n" },
        {
          program: "deno",
          args: ["--version"],
          stdout: "deno 2.0.0 (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n",
        },
      ]),
      fxPins.denoBin,
    ).host,
    env: {
      GITHUB_ACTIONS: "true",
      ARCHGATE_TELEMETRY: "0",
      SUPERMAN_DENO_BIN: fxPins.denoBin,
      SUPERMAN_NODE_BIN: "node",
      PATH: "/bin",
    },
    http: makeFakeHttp().http,
    now: () => FIXED_NOW,
  });
  expect(badPinsAndRuntime.code).toBe(1);
  expect(badPinsAndRuntime.stderr).toContain("doctor: pnpm 12.20.0 does not match the lock pin 12.29.0\n");
  expect(badPinsAndRuntime.stderr).toContain(`doctor: deno version is 2.0.0, expected ${DENO_VERSION}\n`);
});

test("D9: runDoctor in GITHUB_ACTIONS=true fails closed on identity when SUPERMAN_APP_KEY_PATH is set", async () => {
  const fx = makeRepoFixture();
  const expectedPerms = {
    actions: "read",
    checks: "read",
    contents: "write",
    metadata: "read",
    pull_requests: "write",
    statuses: "read",
    workflows: "write",
  };
  const appHttp = makeFakeHttp({
    "https://api.github.com/app": { body: { id: 123456, slug: "r3dlex-superman-bot" } },
    "https://api.github.com/app/installations?per_page=100": {
      body: [
        {
          id: 99,
          app_id: 123456,
          account: { login: "r3dlex" },
          permissions: expectedPerms,
          repository_selection: "selected",
        },
      ],
    },
    "https://api.github.com/app/installations/99": {
      body: {
        id: 99,
        app_id: 123456,
        account: { login: "r3dlex" },
        permissions: expectedPerms,
        repository_selection: "selected",
      },
    },
    "https://api.github.com/app/installations/99/access_tokens": {
      body: {
        token: "ghs_tok",
        expires_at: new Date(FIXED_NOW + 3_600_000).toISOString(),
        permissions: expectedPerms,
        repository_selection: "selected",
      },
    },
    "https://api.github.com/installation/repositories?per_page=100&page=1": {
      body: { total_count: 1, repositories: [{ full_name: "r3dlex/superman" }] },
    },
  });
  for (const keyPath of [fx.key, join(fx.root, "nonexistent.pem")]) {
    const host = makeFakeHost(
      ciToolRoutes([
        { program: "gh", args: ["auth", "status"], stdout: "github.com\n" },
        {
          program: "git",
          args: ["remote", "get-url", "--push", "--all", "origin"],
          stdout: "https://github.com/r3dlex/superman.git\n",
        },
      ]),
      fx.denoBin,
    );
    const res = await runDoctor({
      cwd: fx.root,
      host: host.host,
      env: {
        GITHUB_ACTIONS: "true",
        SUPERMAN_APP_KEY_PATH: keyPath,
        ARCHGATE_TELEMETRY: "0",
        SUPERMAN_DENO_BIN: fx.denoBin,
        SUPERMAN_NODE_BIN: "node",
        PATH: "/bin",
      },
      http: appHttp.http,
      now: () => FIXED_NOW,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe(`doctor: ${CI_APP_KEY_FORBIDDEN}\n`);
    expect(host.calls.some((call) => call.program === "gh")).toBe(false);
    expect(appHttp.calls).toEqual([]);
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
      verdict: string;
      results: { gate: string; status: string; reason?: string }[];
    };
    expect(receipt.verdict).toBe("fail");
    expect(receipt.results).toContainEqual({ gate: "identity", status: "fail", reason: CI_APP_KEY_FORBIDDEN });
  }
});

test("D9: outside CI, runDoctor still requires SUPERMAN_APP_KEY_PATH, gh auth status, and push credentials and refuses approvers", async () => {
  const fx = makeRepoFixture();
  for (const githubActions of [undefined, "false", "", "1"]) {
    const res = await runDoctor({
      cwd: fx.root,
      host: makeFakeHost(
        ciToolRoutes([
          {
            program: "gh",
            args: ["auth", "status"],
            stdout: "github.com\n  ✓ Logged in to github.com account br4vesirrobin\n",
          },
          {
            program: "git",
            args: ["remote", "get-url", "--push", "--all", "origin"],
            stdout: "https://github.com/r3dlex/superman.git\n",
          },
          {
            program: "git",
            args: ["config", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"],
            stdout: "credential.helper\nosxkeychain\0",
            code: 0,
          },
        ]),
        fx.denoBin,
      ).host,
      env: {
        GITHUB_ACTIONS: githubActions,
        ARCHGATE_TELEMETRY: "0",
        SUPERMAN_DENO_BIN: fx.denoBin,
        SUPERMAN_NODE_BIN: "node",
        PATH: "/bin",
      },
      http: makeFakeHttp().http,
      now: () => FIXED_NOW,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("doctor: gh auth status names an approver: br4vesirrobin\n");
    expect(res.stderr).toContain("doctor: push remote origin uses credential helper osxkeychain\n");
    expect(res.stderr).toContain("doctor: SUPERMAN_APP_KEY_PATH is not set\n");
  }
});

test("D9: ciTemplate renders the same-repository fork guard on both gates and g6-slow-<slug>", () => {
  const rendered = ciTemplate(sampleCiProfile());
  const gates = rendered.slice(rendered.indexOf("  gates:"), rendered.indexOf("  g6-slow-cargo-mutants:"));
  const slowCargo = rendered.slice(rendered.indexOf("  g6-slow-cargo-mutants:"), rendered.indexOf("  g6-slow-muex:"));
  const slowMuex = rendered.slice(rendered.indexOf("  g6-slow-muex:"), rendered.indexOf("  nightly:"));
  const nightly = rendered.slice(rendered.indexOf("  nightly:"));

  expect(gates).toContain(
    "    if: github.event_name != 'schedule' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)\n",
  );
  expect(slowCargo).toContain(
    "    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository\n",
  );
  expect(slowMuex).toContain(
    "    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository\n",
  );
  expect(nightly).toContain("    if: github.event_name == 'schedule'\n");
});
