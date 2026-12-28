import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runDoctor } from "../src/doctor.ts";
import type { ExecHost } from "../src/exec.ts";
import type { Http } from "../src/identity.ts";
import { CARGO_MUTANTS_FIXTURES, CARGO_MUTANTS_RECORDED_VERSION } from "./fixtures/cargo-mutants-27.1.0/index.ts";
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

function makeDoctorRepo(lockTools: Record<string, string>): {
  root: string;
  denoBin: string;
  env: Record<string, string | undefined>;
  http: Http;
} {
  const root = mkdtempSync(join(tmpdir(), "superman-doc-cm-"));
  directories.push(root);
  const config = JSON.parse(validConfigText) as Record<string, unknown>;
  const affected = config.affected as { enabled: boolean; cache: { local: boolean; actions: boolean } };
  affected.enabled = false;
  affected.cache.local = false;
  affected.cache.actions = false;
  const gates = {
    ...(config.gates as Record<string, unknown>),
    mutation: {
      enabled: true,
      engines: [{ language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [] }],
    },
  };
  writeFileSync(join(root, "superman.config.json"), JSON.stringify({ ...config, gates }));
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(
    join(root, "superman.lock.json"),
    JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools: { trivy: "0.76.1", node: "26", ...lockTools },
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

function makeDoctorHost(denoBin: string, cargoMutantsReply: Reply): ExecHost {
  const rows: Row[] = [
    [({ program, args }) => program === "cargo" && args[0] === "mutants" && args[1] === "--version", cargoMutantsReply],
    [({ program }) => program === "cargo-mutants", { throwNotFound: true }],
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

describe("doctor cargo-mutants pin verification", () => {
  test("passes when cargo mutants --version matches superman.lock.json pin", async () => {
    const { root, denoBin, env, http } = makeDoctorRepo({ "cargo-mutants": CARGO_MUTANTS_RECORDED_VERSION });
    const host = makeDoctorHost(denoBin, { status: 0, stdout: CARGO_MUTANTS_FIXTURES.versionText });
    const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as { tools: Record<string, unknown> };
    expect(receipt.tools["cargo-mutants"]).toBe("27.1.0");
  });

  test("exits 1 when installed cargo-mutants version mismatches lock pin", async () => {
    const { root, denoBin, env, http } = makeDoctorRepo({ "cargo-mutants": CARGO_MUTANTS_RECORDED_VERSION });
    const host = makeDoctorHost(denoBin, { status: 0, stdout: "cargo-mutants 27.0.0\n" });
    const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("cargo-mutants 27.0.0 does not match the lock pin 27.1.0");
  });

  test("exits 1 when cargo mutants --version emits non-cargo-mutants text", async () => {
    const { root, denoBin, env, http } = makeDoctorRepo({ "cargo-mutants": CARGO_MUTANTS_RECORDED_VERSION });
    const host = makeDoctorHost(denoBin, { status: 0, stdout: "cargo 1.100.1\n" });
    const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("cargo-mutants version is missing");
  });

  test("exits 1 when cargo-mutants pin is absent from superman.lock.json", async () => {
    const { root, denoBin, env, http } = makeDoctorRepo({});
    const host = makeDoctorHost(denoBin, { status: 0, stdout: CARGO_MUTANTS_FIXTURES.versionText });
    const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("cargo-mutants pin is missing from superman.lock.json");
  });

  test.each([
    { label: "missing cargo binary", reply: { throwNotFound: true }, expected: "cargo-mutants is not installed" },
    {
      label: "missing cargo-mutants subcommand",
      reply: { status: 101, stderr: "error: no such command: `mutants`\n" },
      expected: "cargo-mutants is not installed",
    },
    {
      label: "failing cargo mutants --version",
      reply: { status: 1, stderr: "boom" },
      expected: "cargo-mutants --version failed",
    },
  ])("exits 2 on $label", async ({ reply, expected }) => {
    const { root, denoBin, env, http } = makeDoctorRepo({ "cargo-mutants": CARGO_MUTANTS_RECORDED_VERSION });
    const host = makeDoctorHost(denoBin, reply);
    const res = await runDoctor({ cwd: root, host, env, http, now: () => 1_700_000_000_000 });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(expected);
  });
});
