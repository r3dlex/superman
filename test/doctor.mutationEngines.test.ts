import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { runDoctor } from "../src/doctor.ts";
import type { ExecHost } from "../src/exec.ts";
import type { Http } from "../src/identity.ts";
import { RECORDED_MIX_LOCK, RECORDED_MUEX_VERSION } from "./fixtures/muex-0.13.1/recorded.ts";
import { type Reply, type Row, responderHost } from "./support/execHost.ts";

const directories: string[] = [];
const validConfigText = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const PLATFORM = `${process.platform}-${process.arch}`;
const DENO_OUT = "deno 2.9.8 (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n";
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeDoctorRepo(options: {
  engines?: Record<string, unknown>[];
  mutationDisabled?: boolean;
  omitMutation?: boolean;
  omitLock?: boolean;
  lockTools?: Record<string, string>;
  strykerPkgPin?: string;
  strykerInstalled?: string;
  strykerRunnerPkgPin?: string;
  strykerRunnerInstalled?: string;
  emptyPackageJson?: boolean;
  mixLock?: string;
}): { root: string; denoBin: string; env: Record<string, string | undefined>; http: Http } {
  const root = mkdtempSync(join(tmpdir(), "superman-doc-eng-"));
  directories.push(root);
  const config = JSON.parse(validConfigText) as Record<string, unknown>;
  const affected = config.affected as { enabled: boolean; cache: { local: boolean; actions: boolean } };
  affected.enabled = false;
  affected.cache.local = false;
  affected.cache.actions = false;
  const gates = { ...(config.gates as Record<string, unknown>) };
  if (options.omitMutation) {
    delete gates.mutation;
  } else if (options.engines !== undefined) {
    gates.mutation = { enabled: !options.mutationDisabled, engines: options.engines };
  }
  writeFileSync(join(root, "superman.config.json"), JSON.stringify({ ...config, gates }));
  mkdirSync(join(root, ".git"), { recursive: true });
  if (!options.omitLock) {
    writeFileSync(
      join(root, "superman.lock.json"),
      JSON.stringify({
        version: 1,
        pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
        overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
        tools: { trivy: "0.76.1", node: "26", ...(options.lockTools ?? {}) },
      }),
    );
  }
  if (options.strykerPkgPin !== undefined || options.strykerRunnerPkgPin !== undefined || options.emptyPackageJson) {
    const devDependencies: Record<string, string> = {};
    if (options.strykerPkgPin !== undefined) devDependencies["@stryker-mutator/core"] = options.strykerPkgPin;
    if (options.strykerRunnerPkgPin !== undefined) {
      devDependencies["@stryker-mutator/vitest-runner"] = options.strykerRunnerPkgPin;
    }
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", devDependencies }));
  }
  if (options.strykerInstalled !== undefined) {
    mkdirSync(join(root, "node_modules", "@stryker-mutator", "core"), { recursive: true });
    writeFileSync(
      join(root, "node_modules", "@stryker-mutator", "core", "package.json"),
      JSON.stringify({ version: options.strykerInstalled }),
    );
  }
  if (options.strykerRunnerInstalled !== undefined) {
    mkdirSync(join(root, "node_modules", "@stryker-mutator", "vitest-runner"), { recursive: true });
    writeFileSync(
      join(root, "node_modules", "@stryker-mutator", "vitest-runner", "package.json"),
      JSON.stringify({ version: options.strykerRunnerInstalled }),
    );
  }
  if (options.mixLock !== undefined) {
    writeFileSync(join(root, "mix.lock"), options.mixLock);
  }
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
  chmodSync(denoBin, 0o755);
  const key = join(root, "app.pem");
  writeFileSync(key, privateKey, { mode: 0o600 });
  const perms = {
    actions: "write",
    checks: "read",
    contents: "write",
    metadata: "read",
    pull_requests: "write",
    statuses: "read",
    workflows: "write",
  };
  const routes: Record<string, unknown> = {
    "https://api.github.com/app": { id: 123456, slug: "r3dlex-superman-bot" },
    "https://api.github.com/app/installations?per_page=100": [
      { id: 99, app_id: 123456, account: { login: "r3dlex" }, permissions: perms, repository_selection: "selected" },
    ],
    "https://api.github.com/app/installations/99": {
      id: 99,
      app_id: 123456,
      account: { login: "r3dlex" },
      permissions: perms,
      repository_selection: "selected",
    },
    "https://api.github.com/app/installations/99/access_tokens": {
      token: "ghs_test",
      expires_at: new Date(1_700_000_000_000 + 3_600_000).toISOString(),
      permissions: perms,
      repository_selection: "selected",
    },
    "https://api.github.com/installation/repositories?per_page=100&page=1": {
      total_count: 1,
      repositories: [{ full_name: "r3dlex/superman" }],
    },
  };
  const http: Http = async (url) =>
    Object.hasOwn(routes, url)
      ? { status: 200, text: async () => JSON.stringify(routes[url]) }
      : { status: 404, text: async () => "{}" };
  return {
    root,
    denoBin,
    env: {
      ARCHGATE_TELEMETRY: "0",
      SUPERMAN_APP_KEY_PATH: key,
      SUPERMAN_DENO_BIN: denoBin,
      SUPERMAN_NODE_BIN: "node",
      PATH: "/bin",
    },
    http,
  };
}

function makeDoctorHost(denoBin: string, overrides: Record<string, Reply> = {}): ExecHost {
  const rows: Row[] = [
    [
      ({ program, args }) => Object.hasOwn(overrides, [program, ...args].join(" ")),
      (call) => overrides[[call.program, ...call.args].join(" ")] as Reply,
    ],
    [({ program, args }) => program === "gh" && args[0] === "auth", { status: 0, stdout: "ok\n" }],
    [
      ({ program, args }) => program === "git" && args[0] === "remote",
      { status: 0, stdout: "https://github.com/r3dlex/superman.git\n" },
    ],
    [({ program, args }) => program === "git" && args[0] === "config", { status: 1, stdout: "" }],
    [
      ({ program, args }) => program === "git" && args[1] === "--git-path",
      { status: 0, stdout: ".git/superman/receipts\n" },
    ],
    [({ program, args }) => program === "git" && args.includes("--git-common-dir"), { status: 0, stdout: ".git\n" }],
    [({ program, args }) => program === "git" && args[1] === "HEAD", { status: 0, stdout: `${"a".repeat(40)}\n` }],
    [({ program }) => program === "trivy", { status: 0, stdout: "Version: 0.76.1\n" }],
    [
      ({ program, args }) =>
        (program === denoBin || program.endsWith("/deno") || program === "deno") && args[0] === "eval",
      { status: 0, stdout: JSON.stringify({ main: "file:///tmp/$deno$eval.mts", exec: denoBin }) },
    ],
    [
      ({ program }) => program === denoBin || program.endsWith("/deno") || program === "deno",
      { status: 0, stdout: DENO_OUT },
    ],
    [({ program, args }) => program === "node" && args[0] === "--version", { status: 0, stdout: "v26.1.0\n" }],
    [({ program, args }) => program === "node" && args[0] === "-p", { status: 0, stdout: "undefined\n" }],
  ];
  return {
    ...responderHost(rows).host,
    cwd: () => "/fake",
    mainModule: "file:///repo/src/main.ts",
    execPath: () => denoBin,
  } as unknown as ExecHost;
}

function enoent(): Reply {
  return { throwNotFound: true };
}

test("doctor passes when declared Stryker and non-Stryker engine pins match installed versions", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    strykerPkgPin: "10.1.1",
    strykerInstalled: "10.1.1",
    lockTools: { "cargo-mutants": "27.1.0" },
    engines: [
      { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
      { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [] },
    ],
  });
  const host = makeDoctorHost(denoBin, {
    "cargo mutants --version": { status: 0, stdout: "cargo-mutants 27.1.0\n" },
  });
  const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
  expect(res.stderr).toBe("");
  expect(res.code).toBe(0);
  expect(typeof res.receipt).toBe("string");
  const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
    tools: Record<string, unknown>;
    results: { gate: string; status: string }[];
  };
  expect(receipt.results).toContainEqual({ gate: "mutation-engines", status: "pass" });
  expect(receipt.tools.stryker).toBe("10.1.1");
  expect(receipt.tools["cargo-mutants"]).toBe("27.1.0");
});

test("doctor fails with exit 1 when installed engine version differs from lock pin", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    lockTools: { "fake-mutator": "1.2.3" },
    engines: [{ language: "elixir", tool: "fake-mutator", scope: ["lib/**/*.ex"], options: [] }],
  });
  const host = makeDoctorHost(denoBin, {
    "fake-mutator --version": { status: 0, stdout: "fake-mutator 2.0.0\n" },
  });
  const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("fake-mutator 2.0.0 does not match the lock pin 1.2.3");
  expect(typeof res.receipt).toBe("string");
  const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
    results: { gate: string; status: string }[];
  };
  expect(receipt.results.some((r) => r.gate === "mutation-engines" && r.status === "pass")).toBe(false);
});

test("doctor fails with exit 1 when installed Stryker differs from package.json pin", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    strykerPkgPin: "10.1.1",
    strykerInstalled: "10.0.0",
    engines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("stryker 10.0.0 does not match the package.json pin 10.1.1");
});

test("doctor fails with tool error exit 2 when a declared engine is missing from PATH", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    lockTools: { "fake-mutator": "1.2.3" },
    engines: [{ language: "elixir", tool: "fake-mutator", scope: ["lib/**/*.ex"], options: [] }],
  });
  const host = makeDoctorHost(denoBin, { "fake-mutator --version": enoent() });
  const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(2);
  expect(res.stderr).toContain("fake-mutator is not installed");
});

test("doctor reports missing lock pin for declared non-Stryker engine", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    engines: [{ language: "elixir", tool: "fake-mutator", scope: ["lib/**/*.ex"], options: [] }],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("fake-mutator pin is missing from superman.lock.json");
});

test("doctor reports missing pin when Stryker is declared without package.json or lockfile", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    omitLock: true,
    engines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("stryker pin is missing from package.json");
});

test("doctor reports missing pin when non-Stryker engine is declared without lockfile", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    omitLock: true,
    engines: [{ language: "elixir", tool: "fake-mutator", scope: ["lib/**/*.ex"], options: [] }],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("fake-mutator pin is missing from superman.lock.json");
});

test("doctor exits 2 when declared Stryker binary is missing from PATH", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    strykerPkgPin: "10.1.1",
    engines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
  });
  const host = makeDoctorHost(denoBin, { "stryker --version": enoent() });
  const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(2);
  expect(res.stderr).toContain("stryker is not installed");
});

test("doctor exits 1 when declared Stryker version probe emits non-semver text", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    strykerPkgPin: "10.1.1",
    engines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
  });
  const host = makeDoctorHost(denoBin, { "stryker --version": { status: 0, stdout: "bad-output\n" } });
  const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("stryker version is missing");
});

test("doctor exits 2 when non-Stryker engine version probe fails with non-zero status", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    lockTools: { "fake-mutator": "1.2.3" },
    engines: [{ language: "elixir", tool: "fake-mutator", scope: ["lib/**/*.ex"], options: [] }],
  });
  const host = makeDoctorHost(denoBin, { "fake-mutator --version": { status: 1, stderr: "err" } });
  const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(2);
  expect(res.stderr).toContain("fake-mutator --version failed");
});

test("doctor exits 1 when non-Stryker engine version probe omits semver output", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    lockTools: { "fake-mutator": "1.2.3" },
    engines: [{ language: "elixir", tool: "fake-mutator", scope: ["lib/**/*.ex"], options: [] }],
  });
  const host = makeDoctorHost(denoBin, { "fake-mutator --version": { status: 0, stdout: "no-ver\n" } });
  const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("fake-mutator version is missing");
});

test("doctor skips mutation engine checks when gates.mutation is disabled", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    mutationDisabled: true,
    engines: [{ language: "elixir", tool: "fake-mutator", scope: ["lib/**/*.ex"], options: [] }],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(0);
  expect(typeof res.receipt).toBe("string");
  const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
    results: { gate: string; status: string }[];
  };
  expect(receipt.results.some((r) => r.gate === "mutation-engines" && r.status === "pass")).toBe(false);
});

test("doctor skips mutation engine checks when gates.mutation is omitted", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({ omitMutation: true });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(0);
  expect(typeof res.receipt).toBe("string");
  const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
    results: { gate: string; status: string }[];
  };
  expect(receipt.results.some((r) => r.gate === "mutation-engines" && r.status === "pass")).toBe(false);
});

test("doctor ignores language n/a entries while checking declared active engines", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    strykerPkgPin: "10.1.1",
    strykerInstalled: "10.1.1",
    engines: [
      { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
      { language: "python", status: "n/a", reason: "no python tests" },
    ],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(0);
  expect(typeof res.receipt).toBe("string");
  const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
    results: { gate: string; status: string }[];
  };
  expect(receipt.results).toContainEqual({ gate: "mutation-engines", status: "pass" });
});

test("doctor fails when legacy package.json Stryker pin differs from installed version", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    strykerPkgPin: "10.1.1",
    strykerInstalled: "10.0.0",
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("stryker 10.0.0 does not match the package.json pin 10.1.1");
});

test("doctor fails when mutation is enabled and package.json omits Stryker pin", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({ emptyPackageJson: true });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("stryker pin is missing from package.json");
});

test("doctor fails with tool error when pinned vitest-runner package is not installed", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    strykerPkgPin: "10.1.1",
    strykerInstalled: "10.1.1",
    strykerRunnerPkgPin: "10.1.1",
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(2);
  expect(res.stderr).toContain("@stryker-mutator/vitest-runner is not installed");
});

test("doctor fails with exit 1 when installed vitest-runner differs from package.json pin", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    strykerPkgPin: "10.1.1",
    strykerInstalled: "10.1.1",
    strykerRunnerPkgPin: "10.1.1",
    strykerRunnerInstalled: "10.0.0",
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("@stryker-mutator/vitest-runner 10.0.0 does not match the package.json pin 10.1.1");
});

test("doctor passes when both Stryker core and vitest-runner packages match package.json pins", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    strykerPkgPin: "10.1.1",
    strykerInstalled: "10.1.1",
    strykerRunnerPkgPin: "10.1.1",
    strykerRunnerInstalled: "10.1.1",
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(0);
});

test("doctor fails with exit 1 when installed Stryker differs from legacy lockfile pin and package.json is absent", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    lockTools: { stryker: "10.1.1" },
    strykerInstalled: "10.0.0",
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("stryker 10.0.0 does not match the superman.lock.json pin 10.1.1");
});

test("doctor reports Stryker core version mismatch before checking vitest-runner pin", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    strykerPkgPin: "10.1.1",
    strykerInstalled: "10.0.0",
    strykerRunnerPkgPin: "10.1.1",
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("stryker 10.0.0 does not match the package.json pin 10.1.1");
  expect(res.stderr).not.toContain("vitest-runner");
});

test("doctor passes when declared muex version in recorded mix.lock matches superman.lock.json pin", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    lockTools: { muex: RECORDED_MUEX_VERSION },
    mixLock: RECORDED_MIX_LOCK,
    engines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [] }],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.stderr).toBe("");
  expect(res.code).toBe(0);
  const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
    tools: Record<string, unknown>;
    results: { gate: string; status: string }[];
  };
  expect(receipt.results).toContainEqual({ gate: "mutation-engines", status: "pass" });
  expect(receipt.tools.muex).toBe(RECORDED_MUEX_VERSION);
});

test("doctor fails with exit 1 when mix.lock muex version mismatches superman.lock.json pin", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    lockTools: { muex: "0.14.0" },
    mixLock: RECORDED_MIX_LOCK,
    engines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [] }],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("muex 0.13.1 does not match the lock pin 0.14.0");
});

test("doctor fails with exit 1 when muex pin is missing from superman.lock.json", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    mixLock: RECORDED_MIX_LOCK,
    engines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [] }],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("muex pin is missing from superman.lock.json");
});

test("doctor fails with tool error exit 2 when mix.lock is absent for declared muex engine", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    lockTools: { muex: RECORDED_MUEX_VERSION },
    engines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [] }],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(2);
  expect(res.stderr).toContain("mix.lock is missing");
});

test("doctor fails with exit 1 when mix.lock declares a non-hex muex dependency", async () => {
  const { root, denoBin, env, http } = makeDoctorRepo({
    lockTools: { muex: RECORDED_MUEX_VERSION },
    mixLock: '%{\n  "muex": {:git, "https://example.com/muex.git", "abc", []},\n}\n',
    engines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [] }],
  });
  const res = await runDoctor({ cwd: root, host: makeDoctorHost(denoBin), env, http, now: () => 1_700_000_000_000 });
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("pinned hex dependency");
});
