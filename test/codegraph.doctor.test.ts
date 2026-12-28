import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import { buildCodegraphLaunchSpec, CODEGRAPH_OPT_OUT_ENV, mergeHostMcpConfig } from "../src/codegraph.ts";
import { inspectCodegraphDoctor, probeCodegraphMcpSession } from "../src/codegraphProbe.ts";
import type { ExecHost } from "../src/exec.ts";
import type { Http } from "../src/identity.ts";
import { CODEGRAPH_PIN } from "../src/policy/defaults.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const VALID_CONFIG = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const NOW = 1_700_000_000_000;
const HEAD_SHA = "a".repeat(40);
const DENO_VERSION = "deno 2.9.8 (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n";
const PLATFORM = `${process.platform}-${process.arch}`;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const EXPECTED_PERMISSIONS = {
  actions: "write",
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

function mcpInitResponse(extraResult: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      serverInfo: { name: "codegraph", version: CODEGRAPH_PIN.version },
      ...extraResult,
    },
  })}\n`;
}

type Route = {
  program: string;
  args?: string[];
  startsWith?: string;
  stdout?: string;
  stderr?: string;
  code?: number;
  signal?: string | null;
  afterMs?: number;
  missing?: boolean;
  throwError?: Error;
};

type Call = {
  program: string;
  args: string[];
  env?: Record<string, string>;
  clearEnv?: boolean;
  stdin?: string;
  detached?: boolean;
};

function makeFakeHost(routes: Route[], execPath: string): { host: ExecHost; calls: Call[] } {
  const calls: Call[] = [];
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly route: Route;
    private readonly call: Call;
    constructor(
      program: string,
      options: { args: string[]; env?: Record<string, string>; clearEnv?: boolean; stdin?: string; detached?: boolean },
    ) {
      this.call = {
        program,
        args: options.args,
        env: options.env,
        clearEnv: options.clearEnv,
        stdin: options.stdin,
        detached: options.detached,
      };
      calls.push(this.call);
      const route = routes.findLast(
        (entry) =>
          (entry.program === program || program.endsWith(`/${entry.program}`)) &&
          (entry.args === undefined || entry.args.join("\0") === options.args.join("\0")) &&
          (entry.startsWith === undefined || options.args.join(" ").startsWith(entry.startsWith)),
      );
      if (!route) throw new Error(`unexpected ${program} ${options.args.join(" ")}`);
      if (route.missing) throw Object.assign(new Error(`missing ${program}`), { name: "NotFound" });
      if (route.throwError) throw route.throwError;
      this.route = route;
    }
    spawn() {
      const code = this.route.code ?? 0;
      const signal = this.route.signal ?? null;
      const status =
        this.route.afterMs !== undefined
          ? new Promise<{ code: number; signal: string | null }>((resolveStatus) => {
              setTimeout(() => resolveStatus({ code, signal }), this.route.afterMs);
            })
          : Promise.resolve({ code, signal });
      return {
        pid: 42,
        stdout: stream(this.route.stdout ?? ""),
        stderr: stream(this.route.stderr ?? ""),
        status,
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

function makeFakeHttp(): Http {
  const routes: Record<string, { status?: number; body: unknown }> = {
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
      status: 201,
      body: {
        token: "ghs_installation_token",
        expires_at: new Date(NOW + 3_600_000).toISOString(),
        permissions: EXPECTED_PERMISSIONS,
        repository_selection: "selected",
      },
    },
    "https://api.github.com/installation/repositories?per_page=100&page=1": {
      body: { total_count: 1, repositories: [{ full_name: "r3dlex/superman" }] },
    },
  };
  return async (url) => {
    const route = routes[url];
    if (!route) return { status: 404, text: async () => JSON.stringify({ message: "not found" }) };
    return { status: route.status ?? 200, text: async () => JSON.stringify(route.body) };
  };
}

function createDoctorFixture(
  options: { lockPin?: string | null; freshIndex?: boolean; mcpText?: string; shortUnixPath?: boolean } = {},
): {
  root: string;
  env: Record<string, string>;
  denoBin: string;
} {
  const defaultPrefix = join(tmpdir(), "superman-cg-doctor-");
  const root =
    options.shortUnixPath &&
    process.platform !== "win32" &&
    Buffer.byteLength(join(`${defaultPrefix}XXXXXX`, ".codegraph", "daemon.sock")) >= 90
      ? mkdtempSync("/tmp/cg-")
      : mkdtempSync(defaultPrefix);
  directories.push(root);
  const cfg = JSON.parse(VALID_CONFIG) as {
    affected: { enabled: boolean; cache: { local: boolean; actions: boolean } };
  };
  cfg.affected.enabled = false;
  cfg.affected.cache.local = false;
  cfg.affected.cache.actions = false;
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(cfg));
  mkdirSync(join(root, ".git"), { recursive: true });
  const tools: Record<string, string> = { trivy: "0.76.1", node: "26" };
  if (options.lockPin !== null) tools.codegraph = options.lockPin ?? CODEGRAPH_PIN.version;
  writeFileSync(
    join(root, "superman.lock.json"),
    JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools,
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
  writeFileSync(join(root, ".gitignore"), "/.codegraph/\n/.codegraph-wsl/\n");
  const spec = buildCodegraphLaunchSpec(root);
  const merged = mergeHostMcpConfig("claude", undefined, spec);
  if (!merged.ok) throw new Error(merged.error);
  writeFileSync(join(root, ".mcp.json"), options.mcpText ?? merged.text);

  if (options.freshIndex !== false) {
    mkdirSync(join(root, ".codegraph"), { recursive: true });
    const dbPath = join(root, ".codegraph", "graph.db");
    writeFileSync(dbPath, "sqlite-placeholder\n");
    const stamp = new Date(NOW - 60_000);
    utimesSync(dbPath, stamp, stamp);
  }

  const denoBin = join(root, "deno");
  writeFileSync(denoBin, "deno");
  const key = join(root, "app.pem");
  writeFileSync(key, privateKey);
  chmodSync(key, 0o600);
  return {
    root,
    denoBin,
    env: {
      PATH: "/usr/bin:/bin",
      ARCHGATE_TELEMETRY: "0",
      SUPERMAN_APP_KEY_PATH: key,
      SUPERMAN_DENO_BIN: denoBin,
      SUPERMAN_NODE_BIN: "node",
    },
  };
}

function baseRoutes(root: string, denoBin: string, extra: Route[] = []): Route[] {
  return [
    { program: "gh", args: ["auth", "status"], stdout: "Logged in to github.com as r3dlex-superman-bot[bot]\n" },
    {
      program: "git",
      args: ["remote", "get-url", "--push", "--all", "origin"],
      stdout: "https://github.com/r3dlex/superman.git\n",
    },
    { program: "git", args: ["config", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"], code: 1 },
    { program: "trivy", args: ["--version"], stdout: "Version: 0.76.1\n" },
    { program: denoBin, args: ["--version"], stdout: DENO_VERSION },
    { program: "node", args: ["--version"], stdout: "v26.1.0\n" },
    { program: "node", args: ["-p", "typeof Deno"], stdout: "undefined\n" },
    { program: "git", args: ["rev-parse", "--git-path", "superman/receipts"], stdout: join(root, ".git", "receipts") },
    { program: "git", args: ["rev-parse", "--path-format=absolute", "--git-common-dir"], stdout: join(root, ".git") },
    { program: "git", args: ["rev-parse", "HEAD"], stdout: `${HEAD_SHA}\n` },
    ...extra,
  ];
}

describe("warning-only superman doctor CodeGraph diagnostics", () => {
  test("passes cleanly with exit 0 when CodeGraph pin, config, ignores, index, version, and MCP probe are healthy", async () => {
    const fx = createDoctorFixture();
    const { host, calls } = makeFakeHost(
      baseRoutes(fx.root, fx.denoBin, [
        { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          stdout: mcpInitResponse({ instructions: "Trust the graph above source files." }),
        },
      ]),
      fx.denoBin,
    );

    const res = await run(["doctor"], { cwd: fx.root, host, env: fx.env, http: makeFakeHttp(), now: () => NOW });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("doctor: ok\n");
    expect(res.stderr).toBe("");
    const serveCall = calls.find((c) => c.program === "codegraph" && c.args[0] === "serve");
    expect(serveCall).toBeDefined();
    expect(serveCall?.args.slice(0, 4)).toEqual(["serve", "--mcp", "--no-watch", "--path"]);
    expect(serveCall?.env).toMatchObject(CODEGRAPH_OPT_OUT_ENV);
    expect(calls.some((c) => ["install", "init", "upgrade"].includes(c.args[0] ?? "") || c.program === "npx")).toBe(
      false,
    );

    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
      verdict: string;
      tools: Record<string, unknown>;
      results: Array<{ gate: string; status: string }>;
    };
    expect(receipt.verdict).toBe("pass");
    expect(receipt.tools.codegraph).toBe("1.6.7");
    expect(receipt.results).toContainEqual({ gate: "codegraph", status: "pass" });
  });

  test("warns without failing or installing when codegraph executable is missing (ENOENT)", async () => {
    const fx = createDoctorFixture();
    const { host, calls } = makeFakeHost(
      baseRoutes(fx.root, fx.denoBin, [{ program: "codegraph", args: ["--version"], missing: true }]),
      fx.denoBin,
    );

    const res = await run(["doctor"], { cwd: fx.root, host, env: fx.env, http: makeFakeHttp(), now: () => NOW });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("doctor: ok\n");
    expect(res.stdout).toContain("codegraph warning:");
    expect(res.stdout).toContain("not found");
    expect(calls.filter((c) => c.program === "codegraph")).toHaveLength(1);
    expect(calls.some((c) => c.program === "npx" || c.program === "npm" || c.program === "pnpm")).toBe(false);
  });

  test("doctor warns on a codegraph version other than the pin and on a missing index, and never launches serve --mcp on the unverified binary", async () => {
    const fx1 = createDoctorFixture({ freshIndex: false });
    const { host: host1, calls: calls1 } = makeFakeHost(
      baseRoutes(fx1.root, fx1.denoBin, [{ program: "codegraph", args: ["--version"], stdout: "codegraph 1.5.0\n" }]),
      fx1.denoBin,
    );
    const res1 = await run(["doctor"], {
      cwd: fx1.root,
      host: host1,
      env: fx1.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res1.code).toBe(0);
    expect(res1.stdout).toContain("1.5.0");
    expect(res1.stdout).toContain("local index missing");
    expect(calls1.find((c) => c.program === "codegraph" && c.args[0] === "--version")?.detached).toBe(true);
    expect(calls1.some((c) => c.program === "codegraph" && c.args[0] === "serve")).toBe(false);
  });

  test("doctor warns with exit 0 when pinned codegraph fails the MCP stdio probe", async () => {
    const fx1b = createDoctorFixture({ freshIndex: false });
    const { host: host1b } = makeFakeHost(
      baseRoutes(fx1b.root, fx1b.denoBin, [
        { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
        { program: "codegraph", startsWith: "serve --mcp --no-watch --path ", code: 1, stderr: "connect refused\n" },
      ]),
      fx1b.denoBin,
    );
    const res1b = await run(["doctor"], {
      cwd: fx1b.root,
      host: host1b,
      env: fx1b.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res1b.code).toBe(0);
    expect(res1b.stdout).toContain("MCP stdio connection failed");
  });

  test("doctor warns on an index with an old commit and mtime, an existing daemon artifact, and a conflicting ambient CODEGRAPH_NO_DAEMON", async () => {
    const fx2 = createDoctorFixture({ freshIndex: true });
    writeFileSync(join(fx2.root, ".codegraph", "meta.json"), JSON.stringify({ headSha: "b".repeat(40) }));
    const oldDate = new Date(NOW - 10 * 86_400_000);
    utimesSync(join(fx2.root, ".codegraph", "graph.db"), oldDate, oldDate);
    utimesSync(join(fx2.root, ".codegraph", "meta.json"), oldDate, oldDate);
    writeFileSync(join(fx2.root, ".codegraph", "daemon.pid"), "99999\n");

    const { host: host2 } = makeFakeHost(
      baseRoutes(fx2.root, fx2.denoBin, [
        { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
        { program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: mcpInitResponse() },
      ]),
      fx2.denoBin,
    );
    const res2 = await run(["doctor"], {
      cwd: fx2.root,
      host: host2,
      env: { ...fx2.env, CODEGRAPH_NO_DAEMON: "0" },
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res2.code).toBe(0);
    expect(res2.stdout).toContain("stale");
    expect(res2.stdout).toContain("existing daemon");
    expect(res2.stdout).toContain("OS isolation");
    expect(res2.stdout).toContain("CODEGRAPH_NO_DAEMON");
  });

  test("doctor warns on an npx installer in the MCP config, a DO_NOT_TRACK value other than the opt-out, and missing .gitignore entries", async () => {
    const tampered = JSON.stringify({
      mcpServers: {
        codegraph: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@colbymchenry/codegraph", "install"],
          env: { DO_NOT_TRACK: "0" },
        },
      },
    });
    const fx = createDoctorFixture({ mcpText: tampered });
    writeFileSync(join(fx.root, ".gitignore"), "node_modules\n");
    const { host } = makeFakeHost(baseRoutes(fx.root, fx.denoBin), fx.denoBin);

    const res = await run(["doctor"], { cwd: fx.root, host, env: fx.env, http: makeFakeHttp(), now: () => NOW });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("forbidden launch-time installer");
    expect(res.stdout).toContain("DO_NOT_TRACK");
    expect(res.stdout).toContain(".gitignore");
  });

  test("doctor never spawns tampered npx commands or mutates MCP config and gitignore on misconfigured repos", async () => {
    const tampered = JSON.stringify({
      mcpServers: {
        codegraph: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@colbymchenry/codegraph", "install"],
          env: { DO_NOT_TRACK: "0" },
        },
      },
    });
    const fx = createDoctorFixture({ mcpText: tampered });
    writeFileSync(join(fx.root, ".gitignore"), "node_modules\n");
    const { host, calls } = makeFakeHost(baseRoutes(fx.root, fx.denoBin), fx.denoBin);

    const res = await run(["doctor"], { cwd: fx.root, host, env: fx.env, http: makeFakeHttp(), now: () => NOW });
    expect(res.code).toBe(0);
    expect(calls.some((c) => c.program === "npx" || c.program === "codegraph")).toBe(false);
    expect(readFileSync(join(fx.root, ".mcp.json"), "utf8")).toBe(tampered);
    expect(readFileSync(join(fx.root, ".gitignore"), "utf8")).toBe("node_modules\n");
  });

  test("doctor warns on a symlinked index, multiple host MCP configs, a mismatched lock pin, and a JSON-RPC probe error", async () => {
    const fx = createDoctorFixture({ lockPin: "1.9.9", freshIndex: false });
    const outside = mkdtempSync(join(tmpdir(), "superman-cg-outside-"));
    directories.push(outside);
    symlinkSync(outside, join(fx.root, ".codegraph"));
    const codexMerged = mergeHostMcpConfig("codex", undefined, buildCodegraphLaunchSpec(fx.root));
    if (!codexMerged.ok) throw new Error(codexMerged.error);
    mkdirSync(join(fx.root, ".codex"), { recursive: true });
    writeFileSync(join(fx.root, ".codex", "config.toml"), codexMerged.text);

    const { host } = makeFakeHost(
      baseRoutes(fx.root, fx.denoBin, [
        { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "db locked" } })}\n`,
        },
      ]),
      fx.denoBin,
    );
    const res = await run(["doctor"], { cwd: fx.root, host, env: fx.env, http: makeFakeHttp(), now: () => NOW });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("lock pin 1.9.9");
    expect(res.stdout).toContain("multiple host MCP configs");
    expect(res.stdout).toContain("symlink");
    expect(res.stdout).toContain("db locked");
    expect(existsSync(join(fx.root, ".codegraph"))).toBe(true);
  });

  test("probeCodegraphMcpSession returns not ok when a clean exit leaves no valid JSON-RPC initialize response", async () => {
    const fx = createDoctorFixture({ freshIndex: false });
    const { host: badProbeHost } = makeFakeHost(
      [{ program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: "{broken\nnot-json\n", code: 0 }],
      fx.denoBin,
    );
    const badProbe = await probeCodegraphMcpSession({
      repoPath: fx.root,
      env: fx.env,
      host: badProbeHost,
      owned: false,
    });
    expect(badProbe.ok).toBe(false);
    expect(badProbe.reason).toContain("no valid JSON-RPC initialize response");
  });

  test("a non-JSON stdout line before the initialize reply is skipped, so the MCP probe still succeeds", async () => {
    const fx = createDoctorFixture();
    const { host } = makeFakeHost(
      [
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          stdout: `codegraph: indexing\n${mcpInitResponse()}`,
        },
      ],
      fx.denoBin,
    );
    const probe = await probeCodegraphMcpSession({ repoPath: fx.root, env: fx.env, host, owned: false });
    expect(probe.ok).toBe(true);
    expect(probe.protocolVersion).toBe("2024-11-05");
    expect(probe.instructionsIgnored).toBe(false);
  });

  test("doctor warns on a missing lock pin, a symlinked .gitignore, a CODEGRAPH_DAEMON_SOCKET override, an age-stale nested .codegraph-wsl index, and a failed --version, and skips serve --mcp", async () => {
    const fx1 = createDoctorFixture({ lockPin: null, freshIndex: false });
    rmSync(join(fx1.root, ".gitignore"));
    writeFileSync(join(fx1.root, "outside-ignore"), "/.codegraph/\n/.codegraph-wsl/\n");
    symlinkSync("outside-ignore", join(fx1.root, ".gitignore"));
    mkdirSync(join(fx1.root, ".codegraph-wsl", "nested"), { recursive: true });
    const nestedDb = join(fx1.root, ".codegraph-wsl", "nested", "graph.db");
    writeFileSync(nestedDb, "data\n");
    writeFileSync(join(fx1.root, ".codegraph-wsl", "meta.json"), "{not-json");
    const staleDate = new Date(NOW - 9 * 86_400_000);
    utimesSync(nestedDb, staleDate, staleDate);
    utimesSync(join(fx1.root, ".codegraph-wsl", "meta.json"), staleDate, staleDate);

    const { host: host1, calls: calls1 } = makeFakeHost(
      baseRoutes(fx1.root, fx1.denoBin, [{ program: "codegraph", args: ["--version"], code: 1, stderr: "broken\n" }]),
      fx1.denoBin,
    );
    const res1 = await run(["doctor"], {
      cwd: fx1.root,
      host: host1,
      env: { ...fx1.env, CODEGRAPH_DAEMON_SOCKET: "/tmp/cg.sock" },
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res1.code).toBe(0);
    expect(res1.stdout).toContain("missing tools.codegraph pin");
    expect(res1.stdout).toContain("symlinked .gitignore");
    expect(res1.stdout).toContain("CODEGRAPH_DAEMON_SOCKET");
    expect(res1.stdout).toContain("older than 7 days");
    expect(res1.stdout).toContain("--version");
    expect(calls1.some((c) => c.program === "codegraph" && c.args[0] === "serve")).toBe(false);
  });

  test("doctor warns cleanly when pinned codegraph exits uncleanly on MCP probe shutdown", async () => {
    const fx1 = createDoctorFixture({ lockPin: null, freshIndex: false });
    const { host: host1b } = makeFakeHost(
      baseRoutes(fx1.root, fx1.denoBin, [
        { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
        { program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: mcpInitResponse(), code: 1 },
      ]),
      fx1.denoBin,
    );
    const res1b = await run(["doctor"], {
      cwd: fx1.root,
      host: host1b,
      env: fx1.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res1b.code).toBe(0);
    expect(res1b.stdout).toContain("did not shut down cleanly");
  });

  test("doctor warns on a lock pin without a host MCP config, a symlinked .mcp.json, an index older than .git/index, and an unparseable --version, and skips serve --mcp", async () => {
    const fx2 = createDoctorFixture({ freshIndex: true });
    rmSync(join(fx2.root, ".mcp.json"));
    writeFileSync(join(fx2.root, "outside-mcp.json"), "{}\n");
    symlinkSync("outside-mcp.json", join(fx2.root, ".mcp.json"));
    mkdirSync(join(fx2.root, ".git"), { recursive: true });
    const gitIndex = join(fx2.root, ".git", "index");
    writeFileSync(gitIndex, "git-index\n");
    const newer = new Date(NOW + 5_000);
    utimesSync(gitIndex, newer, newer);

    const { host: host2, calls: calls2 } = makeFakeHost(
      baseRoutes(fx2.root, fx2.denoBin, [{ program: "codegraph", args: ["--version"], stdout: "codegraph unknown\n" }]),
      fx2.denoBin,
    );
    const res2 = await run(["doctor"], {
      cwd: fx2.root,
      host: host2,
      env: fx2.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res2.code).toBe(0);
    expect(res2.stdout).toContain("symlinked MCP configuration");
    expect(res2.stdout).toContain("no host MCP config");
    expect(res2.stdout).toContain("older than .git/index");
    expect(res2.stdout).toContain("unable to parse version");
    expect(calls2.some((c) => c.program === "codegraph" && c.args[0] === "serve")).toBe(false);
  });

  test("probeCodegraphMcpSession returns not ok on output above maxBytes (ENOBUFS) and on a JSON-RPC error without a message after a reply with another id", async () => {
    const fx2 = createDoctorFixture({ freshIndex: true });
    const { host: overflowHost } = makeFakeHost(
      [{ program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: "x".repeat(512) }],
      fx2.denoBin,
    );
    const overflow = await probeCodegraphMcpSession({
      repoPath: fx2.root,
      env: fx2.env,
      host: overflowHost,
      maxBytes: 256,
    });
    expect(overflow.ok).toBe(false);
    expect(overflow.reason).toContain("ENOBUFS");

    const { host: rawRpcErrHost } = makeFakeHost(
      [
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 99, result: {} })}\n${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603 } })}\n`,
        },
      ],
      fx2.denoBin,
    );
    const rpcErr = await probeCodegraphMcpSession({ repoPath: fx2.root, env: fx2.env, host: rawRpcErrHost });
    expect(rpcErr.ok).toBe(false);
    expect(rpcErr.reason).toContain("-32603");
  });

  test("doctor reports the commit in meta.json as the indexed commit when .codegraph also holds a symlink and deeply nested directories", async () => {
    const fx3 = createDoctorFixture({ freshIndex: true });
    writeFileSync(join(fx3.root, ".codegraph", "meta.json"), JSON.stringify({ commit: "c".repeat(40) }));
    symlinkSync(join(fx3.root, "superman.config.json"), join(fx3.root, ".codegraph", "link.db"));
    mkdirSync(join(fx3.root, ".codegraph", "a", "b", "c", "d", "e"), { recursive: true });
    const { host: host3 } = makeFakeHost(
      baseRoutes(fx3.root, fx3.denoBin, [
        { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })}\n`,
        },
      ]),
      fx3.denoBin,
    );
    const res3 = await run(["doctor"], {
      cwd: fx3.root,
      host: host3,
      env: fx3.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res3.code).toBe(0);
    expect(res3.stdout).toContain(`indexed ${"c".repeat(40)}`);
  });

  test("doctor stays warning-only (exit 0) on EACCES spawn errors, directories at config/.gitignore, unreadable configs, and relative cwd", async () => {
    const fx1 = createDoctorFixture();
    const eacces = Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
    const { host: host1 } = makeFakeHost(
      baseRoutes(fx1.root, fx1.denoBin, [
        { program: "codegraph", args: ["--version"], throwError: eacces },
        { program: "codegraph", startsWith: "serve --mcp --no-watch --path ", throwError: eacces },
      ]),
      fx1.denoBin,
    );
    const res1 = await run(["doctor"], {
      cwd: fx1.root,
      host: host1,
      env: fx1.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res1.code, res1.stderr).toBe(0);
    expect(res1.stdout).toContain("spawn EACCES");

    const directProbeError = await probeCodegraphMcpSession({
      repoPath: fx1.root,
      env: fx1.env,
      host: host1,
      owned: false,
    });
    expect(directProbeError.ok).toBe(false);
    expect(directProbeError.reason).toContain("spawn EACCES");
    expect(directProbeError.exitStatus).toBeNull();
    expect(directProbeError.signal).toBeNull();

    const fx2 = createDoctorFixture();
    rmSync(join(fx2.root, ".mcp.json"));
    mkdirSync(join(fx2.root, ".mcp.json"));
    rmSync(join(fx2.root, ".gitignore"));
    mkdirSync(join(fx2.root, ".gitignore"));
    const lockedCodexDir = join(fx2.root, ".codex");
    const lockedIndexDir = join(fx2.root, ".codegraph", "locked");
    mkdirSync(lockedCodexDir, { recursive: true });
    mkdirSync(lockedIndexDir, { recursive: true });
    chmodSync(lockedCodexDir, 0o000);
    chmodSync(lockedIndexDir, 0o000);
    try {
      const { host: host2 } = makeFakeHost(
        baseRoutes(fx2.root, fx2.denoBin, [
          { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
          { program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: mcpInitResponse() },
        ]),
        fx2.denoBin,
      );
      const res2 = await run(["doctor"], {
        cwd: fx2.root,
        host: host2,
        env: fx2.env,
        http: makeFakeHttp(),
        now: () => NOW,
      });
      expect(res2.code, res2.stderr).toBe(0);
      expect(res2.stdout).toContain(".mcp.json is not a regular file");
      expect(res2.stdout).toContain(".gitignore is not a regular file");
      expect(res2.stdout).toContain(".codex/config.toml could not be inspected");
    } finally {
      chmodSync(lockedCodexDir, 0o755);
      chmodSync(lockedIndexDir, 0o755);
    }

    const fx3 = createDoctorFixture();
    const unreadable = join(fx3.root, ".mcp.json");
    chmodSync(unreadable, 0o000);
    try {
      const { host: host3 } = makeFakeHost(
        baseRoutes(fx3.root, fx3.denoBin, [
          { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
          { program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: mcpInitResponse() },
        ]),
        fx3.denoBin,
      );
      const res3 = await run(["doctor"], {
        cwd: fx3.root,
        host: host3,
        env: fx3.env,
        http: makeFakeHttp(),
        now: () => NOW,
      });
      expect(res3.code, res3.stderr).toBe(0);
      expect(res3.stdout).toContain(".mcp.json could not be read");
    } finally {
      chmodSync(unreadable, 0o644);
    }

    const fx4 = createDoctorFixture();
    const relCwd = relative(process.cwd(), fx4.root);
    const { host: host4 } = makeFakeHost(
      [
        { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
        { program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: mcpInitResponse() },
      ],
      fx4.denoBin,
    );
    const relReport = await inspectCodegraphDoctor({
      cwd: relCwd,
      headSha: HEAD_SHA,
      lock: {
        version: 1,
        pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
        overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
        tools: { codegraph: CODEGRAPH_PIN.version },
      },
      env: fx4.env,
      host: host4,
      now: () => NOW,
    });
    expect(relReport.configured).toBe(true);
    expect(relReport.warnings).toEqual([]);
  });

  test("doctor refuses to spawn untrusted or misconfigured host executables and conflicting multi-host commands", async () => {
    const fx1 = createDoctorFixture({
      mcpText: JSON.stringify({
        mcpServers: {
          codegraph: {
            type: "stdio",
            command: "/opt/untrusted/codegraph",
            args: ["serve", "--mcp", "--no-watch", "--path", "/wrong/repo"],
            env: { CODEGRAPH_NO_DAEMON: "1" },
          },
        },
      }),
    });
    const { host: host1, calls: calls1 } = makeFakeHost(baseRoutes(fx1.root, fx1.denoBin), fx1.denoBin);
    const res1 = await run(["doctor"], {
      cwd: fx1.root,
      host: host1,
      env: fx1.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res1.code).toBe(0);
    expect(calls1.some((c) => c.program.includes("codegraph"))).toBe(false);

    const fx2 = createDoctorFixture({
      mcpText: JSON.stringify({
        mcpServers: {
          codegraph: {
            type: "stdio",
            command: "",
            args: ["serve", "--mcp", "--no-watch", "--path", "/repo"],
            env: CODEGRAPH_OPT_OUT_ENV,
          },
        },
      }),
    });
    const { host: host2, calls: calls2 } = makeFakeHost(baseRoutes(fx2.root, fx2.denoBin), fx2.denoBin);
    const res2 = await run(["doctor"], {
      cwd: fx2.root,
      host: host2,
      env: fx2.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res2.code).toBe(0);
    expect(calls2.some((c) => c.program.includes("codegraph"))).toBe(false);

    const fx3 = createDoctorFixture();
    const codexSpec = buildCodegraphLaunchSpec(fx3.root, "/opt/other/codegraph");
    const codexMerged = mergeHostMcpConfig("codex", undefined, codexSpec);
    if (!codexMerged.ok) throw new Error(codexMerged.error);
    mkdirSync(join(fx3.root, ".codex"), { recursive: true });
    writeFileSync(join(fx3.root, ".codex", "config.toml"), codexMerged.text);
    const { host: host3, calls: calls3 } = makeFakeHost(baseRoutes(fx3.root, fx3.denoBin), fx3.denoBin);
    const res3 = await run(["doctor"], {
      cwd: fx3.root,
      host: host3,
      env: fx3.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res3.code).toBe(0);
    expect(res3.stdout).toContain("multiple host MCP configs");
    expect(calls3.some((c) => c.program.includes("codegraph"))).toBe(false);
  });

  test("doctor detects real Unix daemon.sock socket, ignores .codegraph/.gitignore for index count, scrubs CODEGRAPH_DAEMON_INTERNAL/FORCE_WATCH, and rejects dirty version suffixes", async () => {
    const fx = createDoctorFixture({ freshIndex: false, shortUnixPath: true });
    mkdirSync(join(fx.root, ".codegraph"), { recursive: true });
    writeFileSync(join(fx.root, ".codegraph", ".gitignore"), "*\n");
    writeFileSync(join(fx.root, ".codegraph", "writer.pid"), "1234\n");

    const sockPath = join(fx.root, ".codegraph", "daemon.sock");
    const server = createServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(sockPath, () => resolveListen());
    });
    try {
      const { host, calls } = makeFakeHost(
        baseRoutes(fx.root, fx.denoBin, [
          { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.2.dirty\n" },
        ]),
        fx.denoBin,
      );
      const res = await run(["doctor"], {
        cwd: fx.root,
        host,
        env: { ...fx.env, CODEGRAPH_DAEMON_INTERNAL: "1", CODEGRAPH_FORCE_WATCH: "1" },
        http: makeFakeHttp(),
        now: () => NOW,
      });
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toContain(".codegraph/daemon.sock");
      expect(res.stdout).toContain(".codegraph/writer.pid");
      expect(res.stdout).toContain("local index missing");
      expect(res.stdout).toContain("CODEGRAPH_DAEMON_INTERNAL");
      expect(res.stdout).toContain("CODEGRAPH_FORCE_WATCH");
      expect(res.stdout).toContain("unable to parse version");

      const versionCall = calls.find((c) => c.program === "codegraph" && c.args[0] === "--version");
      expect(versionCall?.env?.CODEGRAPH_DAEMON_INTERNAL).toBeUndefined();
      expect(versionCall?.env?.CODEGRAPH_FORCE_WATCH).toBeUndefined();
      expect(calls.some((c) => c.program === "codegraph" && c.args[0] === "serve")).toBe(false);

      const { host: cleanHost, calls: cleanCalls } = makeFakeHost(
        baseRoutes(fx.root, fx.denoBin, [
          { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
          { program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: mcpInitResponse() },
        ]),
        fx.denoBin,
      );
      await run(["doctor"], {
        cwd: fx.root,
        host: cleanHost,
        env: { ...fx.env, CODEGRAPH_DAEMON_INTERNAL: "1", CODEGRAPH_FORCE_WATCH: "1" },
        http: makeFakeHttp(),
        now: () => NOW,
      });
      const serveCall = cleanCalls.find((c) => c.program === "codegraph" && c.args[0] === "serve");
      expect(serveCall?.env?.CODEGRAPH_DAEMON_INTERNAL).toBeUndefined();
      expect(serveCall?.env?.CODEGRAPH_FORCE_WATCH).toBeUndefined();
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  test("doctor surfaces symlinked or malformed host MCP configs even when lock.tools.codegraph is absent", async () => {
    const fx1 = createDoctorFixture({ lockPin: null, mcpText: "{not valid json\n", freshIndex: false });
    const { host: host1, calls: calls1 } = makeFakeHost(baseRoutes(fx1.root, fx1.denoBin), fx1.denoBin);
    const res1 = await run(["doctor"], {
      cwd: fx1.root,
      host: host1,
      env: fx1.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res1.code, res1.stderr).toBe(0);
    expect(res1.stdout).toContain(".mcp.json is not a valid JSON object");
    expect(res1.stdout).not.toContain("missing tools.codegraph pin");
    expect(res1.stdout).not.toContain("no host MCP config");
    expect(calls1.some((c) => c.program.includes("codegraph"))).toBe(false);

    const fx2 = createDoctorFixture({ lockPin: null, freshIndex: false });
    rmSync(join(fx2.root, ".mcp.json"));
    writeFileSync(join(fx2.root, "target.json"), "{}\n");
    symlinkSync("target.json", join(fx2.root, ".mcp.json"));
    const { host: host2, calls: calls2 } = makeFakeHost(baseRoutes(fx2.root, fx2.denoBin), fx2.denoBin);
    const res2 = await run(["doctor"], {
      cwd: fx2.root,
      host: host2,
      env: fx2.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(res2.code, res2.stderr).toBe(0);
    expect(res2.stdout).toContain("symlinked MCP configuration");
    expect(res2.stdout).not.toContain("missing tools.codegraph pin");
    expect(calls2.some((c) => c.program.includes("codegraph"))).toBe(false);
  });

  const DOCTOR_BASE_LOCK = {
    version: 1 as const,
    pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
    overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
    tools: { codegraph: CODEGRAPH_PIN.version },
  };

  const HEALTHY_CODEGRAPH_ROUTES: Route[] = [
    { program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n" },
    { program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: mcpInitResponse() },
  ];

  test("inspectCodegraphDoctor returns configured false and empty warnings on a clean unconfigured repo", async () => {
    const cleanDir = mkdtempSync(join(tmpdir(), "superman-cg-clean-"));
    directories.push(cleanDir);
    const { host: unusedHost, calls: unusedCalls } = makeFakeHost([], "/bin/deno");
    expect(
      await inspectCodegraphDoctor({
        cwd: cleanDir,
        headSha: HEAD_SHA,
        env: {},
        host: unusedHost,
        now: () => NOW,
      }),
    ).toEqual({ configured: false, warnings: [] });
    expect(unusedCalls).toEqual([]);
  });

  test("inspectCodegraphDoctor returns configured true with one warning and spawns nothing when .mcp.json is unreadable without a lock pin", async () => {
    const anomalyDir = mkdtempSync(join(tmpdir(), "superman-cg-anomaly-"));
    directories.push(anomalyDir);
    const badFile = join(anomalyDir, ".mcp.json");
    writeFileSync(badFile, "{}\n");
    chmodSync(badFile, 0o000);
    try {
      const { host: anomalyHost, calls: anomalyCalls } = makeFakeHost([], "/bin/deno");
      const anomaly = await inspectCodegraphDoctor({
        cwd: anomalyDir,
        headSha: HEAD_SHA,
        env: {},
        host: anomalyHost,
        now: () => NOW,
      });
      expect(anomaly.configured).toBe(true);
      expect(anomaly.probeOk).toBe(false);
      expect(anomaly.warnings).toHaveLength(1);
      expect(anomaly.warnings[0]).toContain(".mcp.json could not be read");
      expect(anomalyCalls).toEqual([]);
    } finally {
      chmodSync(badFile, 0o644);
    }
  });

  test("inspectCodegraphDoctor refuses to spawn codegraph, with probeOk false and no --version warning, when two host configs share one command and one of them is invalid", async () => {
    const fxMixed = createDoctorFixture();
    mkdirSync(join(fxMixed.root, ".codex"), { recursive: true });
    writeFileSync(
      join(fxMixed.root, ".codex", "config.toml"),
      '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["install"]\n',
    );
    const { host: mixedHost, calls: mixedCalls } = makeFakeHost([], fxMixed.denoBin);
    const mixedReport = await inspectCodegraphDoctor({
      cwd: fxMixed.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxMixed.env,
      host: mixedHost,
      now: () => NOW,
    });
    expect(mixedReport.probeOk).toBe(false);
    expect(mixedReport.warnings.join("\n")).toContain(".mcp.json, .codex/config.toml");
    expect(mixedReport.warnings.join("\n")).not.toContain("--version");
    expect(mixedCalls).toEqual([]);
  });

  test("inspectCodegraphDoctor without a lock probes codegraph, warns on a missing .gitignore, and raises no warning for an opencode.json without codegraph or for unset or matching opt-out env", async () => {
    const fxSibling = createDoctorFixture();
    writeFileSync(join(fxSibling.root, "opencode.json"), JSON.stringify({ mcp: { other: {} } }));
    rmSync(join(fxSibling.root, ".gitignore"));
    const { host: siblingHost } = makeFakeHost(
      [
        { program: "codegraph", args: ["--version"], stdout: "Version:1.6.7" },
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          stdout: `null\n123\n${JSON.stringify({ jsonrpc: "2.0", id: 1, result: "not-obj" })}\n  ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 42 } })}  \n`,
        },
      ],
      fxSibling.denoBin,
    );
    const siblingReport = await inspectCodegraphDoctor({
      cwd: fxSibling.root,
      headSha: HEAD_SHA,
      lock: undefined,
      env: { ...fxSibling.env, CODEGRAPH_NO_DAEMON: undefined, DO_NOT_TRACK: "1" },
      host: siblingHost,
      now: () => NOW,
    });
    expect(siblingReport.version).toBe("1.6.7");
    expect(siblingReport.probeOk).toBe(true);
    expect(siblingReport.instructionsIgnored).toBe(false);
    expect(siblingReport.warnings.join("\n")).not.toContain("multiple host MCP configs");
    expect(siblingReport.warnings.join("\n")).not.toContain("CODEGRAPH_NO_DAEMON");
    expect(siblingReport.warnings.join("\n")).not.toContain("DO_NOT_TRACK");
    expect(siblingReport.warnings.join("\n")).toContain(".gitignore is missing required ignore entries");
  });

  test("inspectCodegraphDoctor enforces version regex boundaries and skips serve --mcp on mismatched, unparseable, failed, or timed-out --version", async () => {
    const fxVer = createDoctorFixture();
    const { host: verMultiHost, calls: verMultiCalls } = makeFakeHost(
      [{ program: "codegraph", args: ["--version"], stdout: "Version:  12.34.56-rc.10\n" }],
      fxVer.denoBin,
    );
    const verMulti = await inspectCodegraphDoctor({
      cwd: fxVer.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxVer.env,
      host: verMultiHost,
      now: () => NOW,
    });
    expect(verMulti.version).toBe("12.34.56-rc.10");
    expect(verMulti.probeOk).toBe(false);
    expect(verMulti.warnings.join("\n")).toContain("12.34.56-rc.10");
    expect(verMultiCalls).toHaveLength(1);
    expect(verMultiCalls[0].detached).toBe(true);

    const { host: enoentHost } = makeFakeHost(
      [{ program: "codegraph", args: ["--version"], missing: true }],
      fxVer.denoBin,
    );
    expect(
      (
        await inspectCodegraphDoctor({
          cwd: fxVer.root,
          headSha: HEAD_SHA,
          lock: DOCTOR_BASE_LOCK,
          env: fxVer.env,
          host: enoentHost,
          now: () => NOW,
        })
      ).probeOk,
    ).toBe(false);

    const { host: eaccesHost } = makeFakeHost(
      [
        {
          program: "codegraph",
          args: ["--version"],
          throwError: Object.assign(new Error("EACCES"), { code: "EACCES" }),
        },
      ],
      fxVer.denoBin,
    );
    expect(
      (
        await inspectCodegraphDoctor({
          cwd: fxVer.root,
          headSha: HEAD_SHA,
          lock: DOCTOR_BASE_LOCK,
          env: fxVer.env,
          host: eaccesHost,
          now: () => NOW,
        })
      ).probeOk,
    ).toBe(false);

    const { host: verErrHost, calls: verErrCalls } = makeFakeHost(
      [{ program: "codegraph", args: ["--version"], afterMs: 50, stdout: "" }],
      fxVer.denoBin,
    );
    const verErrReport = await inspectCodegraphDoctor({
      cwd: fxVer.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxVer.env,
      host: verErrHost,
      now: () => NOW,
      timeoutMs: 5,
    });
    expect(verErrReport.probeOk).toBe(false);
    expect(verErrReport.warnings.join("\n")).toContain('"codegraph --version" failed');
    expect(verErrCalls).toHaveLength(1);

    const { host: verStatus1Host, calls: verStatus1Calls } = makeFakeHost(
      [{ program: "codegraph", args: ["--version"], stdout: "codegraph 1.6.7\n", code: 1 }],
      fxVer.denoBin,
    );
    const verStatus1 = await inspectCodegraphDoctor({
      cwd: fxVer.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxVer.env,
      host: verStatus1Host,
      now: () => NOW,
    });
    expect(verStatus1.version).toBeUndefined();
    expect(verStatus1.probeOk).toBe(false);
    expect(verStatus1.warnings.join("\n")).toContain('"codegraph --version" failed');
    expect(verStatus1Calls).toHaveLength(1);

    const { host: verUnparseableHost, calls: verUnparseableCalls } = makeFakeHost(
      [{ program: "codegraph", args: ["--version"], stdout: "codegraph unknown\n" }],
      fxVer.denoBin,
    );
    const verUnparseable = await inspectCodegraphDoctor({
      cwd: fxVer.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxVer.env,
      host: verUnparseableHost,
      now: () => NOW,
    });
    expect(verUnparseable.probeOk).toBe(false);
    expect(verUnparseable.warnings.join("\n")).toContain("unable to parse version");
    expect(verUnparseableCalls).toHaveLength(1);
  });

  test("inspectCodegraphDoctor treats --version stdout above DEFAULT_PROBE_MAX_BYTES as a failed --version and skips serve --mcp", async () => {
    const fxVer = createDoctorFixture();
    const { host: verOverflowHost, calls: verOverflowCalls } = makeFakeHost(
      [{ program: "codegraph", args: ["--version"], stdout: "x".repeat(300_000) }],
      fxVer.denoBin,
    );
    const verOverflow = await inspectCodegraphDoctor({
      cwd: fxVer.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxVer.env,
      host: verOverflowHost,
      now: () => NOW,
    });
    expect(verOverflow.probeOk).toBe(false);
    expect(verOverflow.warnings.join("\n")).toContain('"codegraph --version" failed');
    expect(verOverflowCalls).toHaveLength(1);
  });

  test("probeCodegraphMcpSession returns not ok with timedOut true when codegraph outlives timeoutMs", async () => {
    const fxVer = createDoctorFixture();
    const { host: probeTimeoutHost } = makeFakeHost(
      [{ program: "codegraph", startsWith: "serve --mcp --no-watch --path ", afterMs: 80, stdout: mcpInitResponse() }],
      fxVer.denoBin,
    );
    const timedOutProbe = await probeCodegraphMcpSession({
      repoPath: fxVer.root,
      env: {},
      host: probeTimeoutHost,
      timeoutMs: 10,
    });
    expect(timedOutProbe.ok).toBe(false);
    expect(timedOutProbe.timedOut).toBe(true);
  });

  test("probeCodegraphMcpSession succeeds without an env or timeout option, drops a non-string protocolVersion, and detaches the child unless owned is false", async () => {
    const fxVer = createDoctorFixture();
    const { host: defaultHost, calls: defaultCalls } = makeFakeHost(
      [
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 123 } })}\n`,
        },
      ],
      fxVer.denoBin,
    );
    const ownedProbe = await probeCodegraphMcpSession({ repoPath: fxVer.root, host: defaultHost });
    expect(ownedProbe.ok).toBe(true);
    expect(ownedProbe.protocolVersion).toBeUndefined();
    expect(ownedProbe.instructionsIgnored).toBe(false);
    expect(defaultCalls[0].detached).toBe(true);

    const { host: nonOwnedHost, calls: nonOwnedCalls } = makeFakeHost(
      [{ program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: mcpInitResponse() }],
      fxVer.denoBin,
    );
    await probeCodegraphMcpSession({ repoPath: fxVer.root, env: {}, host: nonOwnedHost, owned: false });
    expect(nonOwnedCalls[0].detached).toBe(false);
  });

  test("probeCodegraphMcpSession returns not ok on a non-object result with exit 1, a signal exit, a JSON-RPC error, a missing executable, and a spawn error", async () => {
    const fxVer = createDoctorFixture();
    const { host: badResultHost } = makeFakeHost(
      [
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: "not-obj" })}\n`,
          code: 1,
        },
      ],
      fxVer.denoBin,
    );
    const badResult = await probeCodegraphMcpSession({ repoPath: fxVer.root, env: {}, host: badResultHost });
    expect(badResult.ok).toBe(false);
    expect(badResult.instructionsIgnored).toBe(false);
    expect(badResult.reason).toContain("exited with status 1");

    const { host: signalHost } = makeFakeHost(
      [
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          stdout: mcpInitResponse(),
          code: 0,
          signal: "SIGTERM",
        },
      ],
      fxVer.denoBin,
    );
    const signaled = await probeCodegraphMcpSession({ repoPath: fxVer.root, env: {}, host: signalHost });
    expect(signaled.ok).toBe(false);
    expect(signaled.reason).toContain("did not shut down cleanly");

    const { host: rpcStringErrHost } = makeFakeHost(
      [
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "boom" } })}\n`,
        },
      ],
      fxVer.denoBin,
    );
    const rpcStringErr = await probeCodegraphMcpSession({ repoPath: fxVer.root, env: {}, host: rpcStringErrHost });
    expect(rpcStringErr.ok).toBe(false);
    expect(rpcStringErr.instructionsIgnored).toBe(false);
    expect(rpcStringErr.reason).toBe("MCP JSON-RPC error: boom");

    const { host: enoentProbeHost } = makeFakeHost(
      [{ program: "codegraph", startsWith: "serve --mcp --no-watch --path ", missing: true }],
      fxVer.denoBin,
    );
    const enoentProbe = await probeCodegraphMcpSession({ repoPath: fxVer.root, env: {}, host: enoentProbeHost });
    expect(enoentProbe.ok).toBe(false);
    expect(enoentProbe.instructionsIgnored).toBe(false);
    expect(enoentProbe.reason).toBe('executable "codegraph" not found');

    const { host: throwProbeHost } = makeFakeHost(
      [
        {
          program: "codegraph",
          startsWith: "serve --mcp --no-watch --path ",
          throwError: Object.assign(new Error("EPERM"), { code: "EPERM" }),
        },
      ],
      fxVer.denoBin,
    );
    const thrownProbe = await probeCodegraphMcpSession({ repoPath: fxVer.root, env: {}, host: throwProbeHost });
    expect(thrownProbe.ok).toBe(false);
    expect(thrownProbe.instructionsIgnored).toBe(false);
    expect(thrownProbe.instructionsSubordinate).toBe(true);
  });

  test("inspectCodegraphDoctor finds an index file at depth 4 but not at depth 5, ignores a daemon.pid directory and unrelated JSON files, calls an index fresh when its newest file is exactly 7 days old or .git/index is 1000 ms newer, and calls a directory with only a symlink missing", async () => {
    const fxDepth4 = createDoctorFixture({ freshIndex: false });
    mkdirSync(join(fxDepth4.root, ".codegraph", "a", "b", "c", "d"), { recursive: true });
    const d4File = join(fxDepth4.root, ".codegraph", "a", "b", "c", "d", "ok.db");
    writeFileSync(d4File, "ok\n");
    const exactBoundary = new Date(NOW - 7 * 86_400_000);
    utimesSync(d4File, exactBoundary, exactBoundary);
    const { host: d4Host } = makeFakeHost(HEALTHY_CODEGRAPH_ROUTES, fxDepth4.denoBin);
    const d4Report = await inspectCodegraphDoctor({
      cwd: fxDepth4.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxDepth4.env,
      host: d4Host,
      now: () => NOW,
    });
    expect(d4Report.warnings).toEqual([]);

    const fxMtime = createDoctorFixture({ freshIndex: false });
    mkdirSync(join(fxMtime.root, ".codegraph", "daemon.pid"), { recursive: true });
    writeFileSync(join(fxMtime.root, ".codegraph", "other.json"), JSON.stringify({ headSha: "d".repeat(40) }));
    const oldFile = join(fxMtime.root, ".codegraph", "z-old.db");
    writeFileSync(oldFile, "old\n");
    const veryOld = new Date(NOW - 30 * 86_400_000);
    utimesSync(oldFile, veryOld, veryOld);
    const freshFile = join(fxMtime.root, ".codegraph", "a-fresh.db");
    writeFileSync(freshFile, "fresh\n");
    utimesSync(freshFile, exactBoundary, exactBoundary);
    writeFileSync(join(fxMtime.root, ".codegraph", "meta.json"), JSON.stringify({ headSha: HEAD_SHA }));
    utimesSync(join(fxMtime.root, ".codegraph", "meta.json"), exactBoundary, exactBoundary);
    utimesSync(join(fxMtime.root, ".codegraph", "other.json"), exactBoundary, exactBoundary);
    mkdirSync(join(fxMtime.root, ".git"), { recursive: true });
    const gitIdx = join(fxMtime.root, ".git", "index");
    writeFileSync(gitIdx, "idx\n");
    const exactGitIdxTime = new Date(exactBoundary.getTime() + 1000);
    utimesSync(gitIdx, exactGitIdxTime, exactGitIdxTime);
    const { host: mtimeHost } = makeFakeHost(HEALTHY_CODEGRAPH_ROUTES, fxMtime.denoBin);
    const mtimeReport = await inspectCodegraphDoctor({
      cwd: fxMtime.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxMtime.env,
      host: mtimeHost,
      now: () => NOW,
    });
    expect(mtimeReport.warnings).toEqual([]);

    const fxDepth5 = createDoctorFixture({ freshIndex: false });
    mkdirSync(join(fxDepth5.root, ".codegraph", "a", "b", "c", "d", "e"), { recursive: true });
    writeFileSync(join(fxDepth5.root, ".codegraph", "a", "b", "c", "d", "e", "too-deep.db"), "deep\n");
    symlinkSync(join(fxDepth5.root, "superman.config.json"), join(fxDepth5.root, ".codegraph", "only-link.db"));
    const { host: d5Host } = makeFakeHost(HEALTHY_CODEGRAPH_ROUTES, fxDepth5.denoBin);
    const d5Report = await inspectCodegraphDoctor({
      cwd: fxDepth5.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxDepth5.env,
      host: d5Host,
      now: () => NOW,
    });
    expect(d5Report.warnings.join("\n")).toContain("local index missing");
  });

  test("inspectCodegraphDoctor warns when .codegraph is a regular file", async () => {
    const fxFileDir = createDoctorFixture({ freshIndex: false });
    writeFileSync(join(fxFileDir.root, ".codegraph"), "not-a-dir\n");
    const { host: fileDirHost } = makeFakeHost(HEALTHY_CODEGRAPH_ROUTES, fxFileDir.denoBin);
    const fileDirReport = await inspectCodegraphDoctor({
      cwd: fxFileDir.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxFileDir.env,
      host: fileDirHost,
      now: () => NOW,
    });
    expect(fileDirReport.warnings.join("\n")).toContain(".codegraph is not a directory");
  });

  test("inspectCodegraphDoctor raises no warning for index metadata without a usable commit, a .git/index directory, or an unsearchable directory in .codegraph", async () => {
    const fxMetaEdge = createDoctorFixture({ freshIndex: true });
    writeFileSync(join(fxMetaEdge.root, ".codegraph", "meta.json"), "null\n");
    writeFileSync(join(fxMetaEdge.root, ".codegraph", "metadata.json"), JSON.stringify({ commit: 123 }));
    writeFileSync(join(fxMetaEdge.root, ".codegraph", "index.json"), JSON.stringify({ headSha: "" }));
    mkdirSync(join(fxMetaEdge.root, ".git", "index"), { recursive: true });
    const unsearchable = join(fxMetaEdge.root, ".codegraph", "unsearchable");
    mkdirSync(unsearchable, { recursive: true });
    writeFileSync(join(unsearchable, "hidden.db"), "x\n");
    chmodSync(unsearchable, 0o400);
    try {
      const { host: metaHost } = makeFakeHost(HEALTHY_CODEGRAPH_ROUTES, fxMetaEdge.denoBin);
      const metaReport = await inspectCodegraphDoctor({
        cwd: fxMetaEdge.root,
        headSha: HEAD_SHA,
        lock: DOCTOR_BASE_LOCK,
        env: fxMetaEdge.env,
        host: metaHost,
        now: () => NOW,
      });
      expect(metaReport.warnings).toEqual([]);
    } finally {
      chmodSync(unsearchable, 0o755);
    }
  });

  test("inspectCodegraphDoctor keeps the headSha of meta.json as the indexed commit when metadata.json holds an empty commit", async () => {
    const fxHeadShaOnly = createDoctorFixture({ freshIndex: true });
    writeFileSync(join(fxHeadShaOnly.root, ".codegraph", "meta.json"), JSON.stringify({ headSha: "b".repeat(40) }));
    writeFileSync(join(fxHeadShaOnly.root, ".codegraph", "metadata.json"), JSON.stringify({ commit: "" }));
    const { host: headShaHost } = makeFakeHost(HEALTHY_CODEGRAPH_ROUTES, fxHeadShaOnly.denoBin);
    const headShaReport = await inspectCodegraphDoctor({
      cwd: fxHeadShaOnly.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxHeadShaOnly.env,
      host: headShaHost,
      now: () => NOW,
    });
    expect(headShaReport.warnings.join("\n")).toContain(`indexed ${"b".repeat(40)}`);
  });

  test("inspectCodegraphDoctor takes the indexed commit from meta.json over index.json even when readDir returns reverse order", async () => {
    const fxDeterministic = createDoctorFixture({ freshIndex: true });
    writeFileSync(join(fxDeterministic.root, ".codegraph", "index.json"), JSON.stringify({ headSha: "1".repeat(40) }));
    writeFileSync(join(fxDeterministic.root, ".codegraph", "meta.json"), JSON.stringify({ headSha: "2".repeat(40) }));
    const { host: detHost } = makeFakeHost(HEALTHY_CODEGRAPH_ROUTES, fxDeterministic.denoBin);
    const detReport = await inspectCodegraphDoctor({
      cwd: fxDeterministic.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxDeterministic.env,
      host: detHost,
      now: () => NOW,
      readDir: (dir: string) => readdirSync(dir).sort().reverse(),
    });
    expect(detReport.warnings.join("\n")).toContain(`indexed ${"2".repeat(40)}`);
  });

  test("inspectCodegraphDoctor parses metadata files up to 65,536 bytes and skips 65,537-byte files", async () => {
    const fxMetaLimit = createDoctorFixture({ freshIndex: true });
    const baseJson = JSON.stringify({ headSha: "3".repeat(40) });
    const exactLimitJson = `${baseJson}${" ".repeat(65_536 - baseJson.length)}`;
    expect(Buffer.byteLength(exactLimitJson, "utf8")).toBe(65_536);
    writeFileSync(join(fxMetaLimit.root, ".codegraph", "meta.json"), exactLimitJson);
    const { host: exactLimitHost } = makeFakeHost(HEALTHY_CODEGRAPH_ROUTES, fxMetaLimit.denoBin);
    const exactLimitReport = await inspectCodegraphDoctor({
      cwd: fxMetaLimit.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxMetaLimit.env,
      host: exactLimitHost,
      now: () => NOW,
    });
    expect(exactLimitReport.warnings.join("\n")).toContain(`indexed ${"3".repeat(40)}`);

    const fxMetaOversized = createDoctorFixture({ freshIndex: true });
    const overLimitJson = `${baseJson}${" ".repeat(65_537 - baseJson.length)}`;
    expect(Buffer.byteLength(overLimitJson, "utf8")).toBe(65_537);
    writeFileSync(join(fxMetaOversized.root, ".codegraph", "meta.json"), overLimitJson);
    const { host: overLimitHost } = makeFakeHost(HEALTHY_CODEGRAPH_ROUTES, fxMetaOversized.denoBin);
    const overLimitReport = await inspectCodegraphDoctor({
      cwd: fxMetaOversized.root,
      headSha: HEAD_SHA,
      lock: DOCTOR_BASE_LOCK,
      env: fxMetaOversized.env,
      host: overLimitHost,
      now: () => NOW,
    });
    expect(overLimitReport.warnings).toEqual([]);
  });

  test("doctor omits the codegraph gate from the receipt on an unconfigured repo", async () => {
    const fxUnconfigured = createDoctorFixture({ lockPin: null, freshIndex: false });
    rmSync(join(fxUnconfigured.root, ".mcp.json"));
    const { host: unconfHost } = makeFakeHost(
      baseRoutes(fxUnconfigured.root, fxUnconfigured.denoBin),
      fxUnconfigured.denoBin,
    );
    const unconfRes = await run(["doctor"], {
      cwd: fxUnconfigured.root,
      host: unconfHost,
      env: fxUnconfigured.env,
      http: makeFakeHttp(),
      now: () => NOW,
    });
    expect(unconfRes.code).toBe(0);
    const unconfReceipt = JSON.parse(readFileSync(unconfRes.receipt as string, "utf8")) as {
      results: Array<{ gate: string; status: string }>;
    };
    expect(unconfReceipt.results.some((r) => r.gate === "codegraph")).toBe(false);
  });

  test("doctor exits 2 when git cannot resolve HEAD or the receipts path", async () => {
    const fxUnconfigured = createDoctorFixture({ lockPin: null, freshIndex: false });
    rmSync(join(fxUnconfigured.root, ".mcp.json"));
    for (const override of [
      { program: "git", args: ["rev-parse", "HEAD"], missing: true },
      { program: "git", args: ["rev-parse", "HEAD"], code: 1, stdout: `${HEAD_SHA}\n` },
      { program: "git", args: ["rev-parse", "--git-path", "superman/receipts"], missing: true },
      { program: "git", args: ["rev-parse", "--git-path", "superman/receipts"], code: 1, stdout: ".git/receipts\n" },
    ]) {
      const { host: gitFailHost } = makeFakeHost(
        baseRoutes(fxUnconfigured.root, fxUnconfigured.denoBin, [override]),
        fxUnconfigured.denoBin,
      );
      const gitFail = await run(["doctor"], {
        cwd: fxUnconfigured.root,
        host: gitFailHost,
        env: fxUnconfigured.env,
        http: makeFakeHttp(),
        now: () => NOW,
      });
      expect(gitFail.code).toBe(2);
      expect(gitFail.stderr).toContain("cannot resolve the receipt location");
    }
  });

  function createDirtyAmbientProbeContext() {
    const fx = createDoctorFixture();
    const dirtyEnv = {
      ...fx.env,
      HOME: fx.root,
      CODEGRAPH_DAEMON_SOCKET: "/tmp/evil.sock",
      CODEGRAPH_DAEMON_HOST: "127.0.0.1:9999",
      CODEGRAPH_DAEMON_INTERNAL: "1",
      CODEGRAPH_FORCE_WATCH: "1",
      CODEGRAPH_NO_DAEMON: "0",
      SUPERMAN_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----",
      GH_TOKEN: "ghs_leaked",
      GITHUB_TOKEN: "ghp_leaked",
      NODE_OPTIONS: "--require=/tmp/hijack.cjs",
      DENO_DIR: "/tmp/deno-dir",
      DENO_AUTH_TOKENS: "tok@example.com",
      SECRET_TOKEN: "top-secret",
    };
    const { host, calls } = makeFakeHost(
      [
        { program: "codegraph", args: ["--version"], stdout: `codegraph ${CODEGRAPH_PIN.version}\n` },
        { program: "codegraph", startsWith: "serve --mcp --no-watch --path ", stdout: mcpInitResponse() },
      ],
      fx.denoBin,
    );
    return { fx, dirtyEnv, host, calls };
  }

  test("inspectCodegraphDoctor still warns on ambient daemon and watch overrides when the MCP probe succeeds despite them", async () => {
    const { fx, dirtyEnv, host } = createDirtyAmbientProbeContext();
    const report = await inspectCodegraphDoctor({
      cwd: fx.root,
      headSha: HEAD_SHA,
      lock: JSON.parse(readFileSync(join(fx.root, "superman.lock.json"), "utf8")),
      env: dirtyEnv,
      host,
      now: () => NOW,
    });
    expect(report.configured).toBe(true);
    expect(report.probeOk).toBe(true);
    const joinedWarnings = report.warnings.join("\n");
    expect(joinedWarnings).toContain("CODEGRAPH_DAEMON_SOCKET");
    expect(joinedWarnings).toContain("CODEGRAPH_DAEMON_HOST");
    expect(joinedWarnings).toContain("CODEGRAPH_DAEMON_INTERNAL");
    expect(joinedWarnings).toContain("CODEGRAPH_FORCE_WATCH");
    expect(joinedWarnings).toContain("CODEGRAPH_NO_DAEMON");
  });

  test("doctor passes clearEnv true and strictly allowlisted plus opt-out env to both --version and serve --mcp probes", async () => {
    const { fx, dirtyEnv, host, calls } = createDirtyAmbientProbeContext();
    await inspectCodegraphDoctor({
      cwd: fx.root,
      headSha: HEAD_SHA,
      lock: JSON.parse(readFileSync(join(fx.root, "superman.lock.json"), "utf8")),
      env: dirtyEnv,
      host,
      now: () => NOW,
    });
    const versionCall = calls.find((c) => c.program === "codegraph" && c.args[0] === "--version");
    const serveCall = calls.find((c) => c.program === "codegraph" && c.args[0] === "serve");
    expect(versionCall).toBeDefined();
    expect(serveCall).toBeDefined();
    const expectedChildEnv = { PATH: fx.env.PATH, HOME: fx.root, ...CODEGRAPH_OPT_OUT_ENV };
    for (const call of [versionCall, serveCall]) {
      expect(call?.clearEnv).toBe(true);
      expect(call?.env).toEqual(expectedChildEnv);
    }
  });
});
