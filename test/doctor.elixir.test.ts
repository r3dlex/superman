import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runDoctor } from "../src/doctor.ts";
import type { Http, HttpRequest } from "../src/identity.ts";
import {
  RECORDED_ELIXIR_118_VERSION_STDOUT,
  RECORDED_ELIXIR_119_VERSION_STDOUT,
  RECORDED_ELIXIR_120_VERSION_STDOUT,
} from "./fixtures/elixirXref.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { type Row, responderHost } from "./support/execHost.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const validConfig = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const NOW = 1_700_000_000_000;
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

function createDoctorFixture(withMixExs: boolean): { root: string; key: string; denoBin: string } {
  const root = mkdtempSync(join(tmpdir(), "superman-doctor-elixir-"));
  directories.push(root);
  const cfg = JSON.parse(validConfig) as {
    affected: { enabled: boolean; cache: { local: boolean; actions: boolean } };
  };
  cfg.affected.enabled = false;
  cfg.affected.cache.local = false;
  cfg.affected.cache.actions = false;
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(cfg), "utf8");
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(
    join(root, "superman.lock.json"),
    JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools: { trivy: "0.76.1", node: "26" },
    }),
    "utf8",
  );
  mkdirSync(join(root, ".superman", "ci"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export {};\n", "utf8");
  writeFileSync(
    join(root, ".superman", "ci", "tool-assets.json"),
    JSON.stringify({
      deno: {
        version: "2.9.8",
        [PLATFORM]: { binarySha256: sha("deno") },
        digests: [{ name: "entry", path: "src/main.ts", sha256: sha("export {};\n") }],
      },
    }),
    "utf8",
  );
  if (withMixExs) {
    writeFileSync(
      join(root, "mix.exs"),
      'defmodule Demo.MixProject do\n  use Mix.Project\n  def project, do: [apps_path: "apps", version: "0.1.0"]\nend\n',
      "utf8",
    );
  }
  const denoBin = join(root, "deno");
  writeFileSync(denoBin, "deno", "utf8");
  const key = join(root, "app.pem");
  writeFileSync(key, privateKey, "utf8");
  chmodSync(key, 0o600);
  return { root, key, denoBin };
}

function createFakeHttp(): Http {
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
  return async (url: string, _init: HttpRequest) => ({
    status: routes[url] ? 200 : 404,
    text: async () => JSON.stringify(routes[url] ?? { message: "not found" }),
  });
}

function doctorRows(elixirRow?: Row): Row[] {
  const rows: Row[] = [
    [
      (c) => c.program === "git" && c.args[0] === "remote" && c.args[1] === "get-url",
      { stdout: "https://github.com/r3dlex/superman.git\n" },
    ],
    [(c) => c.program === "git" && c.args[0] === "config", { status: 1 }],
    [
      (c) => c.program === "gh" && c.args[0] === "auth",
      { stdout: "github.com\n  ✓ Logged in to github.com account r3dlex-superman-bot[bot]\n" },
    ],
    [(c) => c.program === "trivy" && c.args[0] === "--version", { stdout: "Version: 0.76.1\n" }],
    [(c) => c.program.endsWith("deno") && c.args[0] === "--version", { stdout: DENO_VERSION }],
    [(c) => c.program === "node" && c.args[0] === "--version", { stdout: "v26.0.0\n" }],
    [(c) => c.program === "node" && c.args[0] === "-p", { stdout: "undefined\n" }],
    [(c) => c.program === "git" && c.args[1] === "--git-path", { stdout: ".git/superman/receipts\n" }],
    [(c) => c.program === "git" && c.args.includes("--git-common-dir"), { stdout: ".git\n" }],
    [
      (c) => c.program === "git" && c.args[0] === "rev-parse" && c.args[1] === "HEAD",
      { stdout: `${"a".repeat(40)}\n` },
    ],
  ];
  if (elixirRow) rows.unshift(elixirRow);
  return rows;
}

function doctorEnv(fix: { key: string; denoBin: string }): Record<string, string | undefined> {
  return cleanAffectedEnv({
    ARCHGATE_TELEMETRY: "0",
    SUPERMAN_APP_KEY_PATH: fix.key,
    SUPERMAN_DENO_BIN: fix.denoBin,
  });
}

describe("doctor note for Elixir < 1.19", () => {
  test("Elixir < 1.19 emits a non-blocking doctor note and records unarmed elixir status + version", async () => {
    const fix = createDoctorFixture(true);
    const { host } = responderHost(
      doctorRows([
        (c) => c.program === "elixir" && c.args.join(" ") === "--version",
        { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT },
      ]),
      fix.root,
    );
    const res = await runDoctor({
      cwd: fix.root,
      host: { ...host, mainModule: "file:///repo/src/main.ts", execPath: () => fix.denoBin },
      env: doctorEnv(fix),
      http: createFakeHttp(),
      now: () => NOW,
    });

    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("doctor: ok");
    expect(res.stdout).toContain("1.18.4");
    expect(res.stdout).toContain("1.19");
    expect(res.stdout).toContain("package");
    expect(res.receipt).toBeDefined();
    if (res.receipt) {
      const receipt = JSON.parse(readFileSync(res.receipt, "utf8")) as {
        tools: Record<string, unknown>;
        results: { gate: string; status: string; reason?: string }[];
      };
      expect(receipt.tools.elixir).toBe("1.18.4");
      expect(receipt.results).toContainEqual({
        gate: "elixir",
        status: "unarmed",
        reason: expect.stringContaining("1.18.4"),
      });
    }
  });

  test("Elixir >= 1.19 passes doctor cleanly without an Elixir degradation note", async () => {
    for (const [stdout, expected] of [
      [RECORDED_ELIXIR_119_VERSION_STDOUT, "1.19.0"],
      [RECORDED_ELIXIR_120_VERSION_STDOUT, "1.20.5"],
    ] as const) {
      const fix = createDoctorFixture(true);
      const { host } = responderHost(
        doctorRows([(c) => c.program === "elixir" && c.args.join(" ") === "--version", { stdout }]),
        fix.root,
      );
      const res = await runDoctor({
        cwd: fix.root,
        host: { ...host, mainModule: "file:///repo/src/main.ts", execPath: () => fix.denoBin },
        env: doctorEnv(fix),
        http: createFakeHttp(),
        now: () => NOW,
      });

      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toBe("doctor: ok\n");
      expect(res.receipt).toBeDefined();
      if (res.receipt) {
        const receipt = JSON.parse(readFileSync(res.receipt, "utf8")) as {
          tools: Record<string, unknown>;
          results: { gate: string; status: string }[];
        };
        expect(receipt.tools.elixir).toBe(expected);
        expect(receipt.results).toContainEqual({ gate: "elixir", status: "pass" });
      }
    }
  });

  test("doctor exits 0 with an unarmed note when elixir is missing with ENOENT", async () => {
    const missingFix = createDoctorFixture(true);
    const missingHost = responderHost(
      doctorRows([(c) => c.program === "elixir", { throwNotFound: true }]),
      missingFix.root,
    );
    const missingRes = await runDoctor({
      cwd: missingFix.root,
      host: { ...missingHost.host, mainModule: "file:///repo/src/main.ts", execPath: () => missingFix.denoBin },
      env: doctorEnv(missingFix),
      http: createFakeHttp(),
      now: () => NOW,
    });
    expect(missingRes.code, missingRes.stderr).toBe(0);
    expect(missingRes.stdout).toContain("elixir not found");
  });

  test("doctor exits 2 with a tool error when elixir --version exits non-zero", async () => {
    const failFix = createDoctorFixture(true);
    const failHost = responderHost(
      doctorRows([(c) => c.program === "elixir", { status: 1, stderr: "boom" }]),
      failFix.root,
    );
    const failRes = await runDoctor({
      cwd: failFix.root,
      host: { ...failHost.host, mainModule: "file:///repo/src/main.ts", execPath: () => failFix.denoBin },
      env: doctorEnv(failFix),
      http: createFakeHttp(),
      now: () => NOW,
    });
    expect(failRes.code).toBe(2);
    expect(failRes.stderr).toContain("elixir --version failed");
  });

  test("doctor exits 2 with a tool error on non-ENOENT spawn errors such as ENOBUFS", async () => {
    const bufFix = createDoctorFixture(true);
    const bufHost = responderHost(
      doctorRows([(c) => c.program === "elixir", { stdout: "x".repeat(1_048_577), status: 0 }]),
      bufFix.root,
    );
    const bufRes = await runDoctor({
      cwd: bufFix.root,
      host: { ...bufHost.host, mainModule: "file:///repo/src/main.ts", execPath: () => bufFix.denoBin },
      env: doctorEnv(bufFix),
      http: createFakeHttp(),
      now: () => NOW,
    });
    expect(bufRes.code).toBe(2);
    expect(bufRes.stderr).toContain("elixir --version failed");
  });

  test("doctor exits 1 when elixir --version exits 0 without an Elixir version line", async () => {
    const badVerFix = createDoctorFixture(true);
    const badVerHost = responderHost(
      doctorRows([(c) => c.program === "elixir", { stdout: "Erlang/OTP 29\n" }]),
      badVerFix.root,
    );
    const badVerRes = await runDoctor({
      cwd: badVerFix.root,
      host: { ...badVerHost.host, mainModule: "file:///repo/src/main.ts", execPath: () => badVerFix.denoBin },
      env: doctorEnv(badVerFix),
      http: createFakeHttp(),
      now: () => NOW,
    });
    expect(badVerRes.code).toBe(1);
    expect(badVerRes.stderr).toContain("elixir version is missing");
  });

  test("doctor does not spawn elixir in a repository without mix.exs", async () => {
    const nonElixirFix = createDoctorFixture(false);
    const nonElixirHost = responderHost(doctorRows(), nonElixirFix.root);
    const nonElixirRes = await runDoctor({
      cwd: nonElixirFix.root,
      host: { ...nonElixirHost.host, mainModule: "file:///repo/src/main.ts", execPath: () => nonElixirFix.denoBin },
      env: doctorEnv(nonElixirFix),
      http: createFakeHttp(),
      now: () => NOW,
    });
    expect(nonElixirRes.code, nonElixirRes.stderr).toBe(0);
    expect(nonElixirHost.calls.some((c) => c.program === "elixir")).toBe(false);
  });

  test("doctor ignores a directory named mix.exs and does not spawn elixir", async () => {
    const dirMixFix = createDoctorFixture(false);
    mkdirSync(join(dirMixFix.root, "mix.exs"));
    const dirMixHost = responderHost(doctorRows(), dirMixFix.root);
    const dirMixRes = await runDoctor({
      cwd: dirMixFix.root,
      host: { ...dirMixHost.host, mainModule: "file:///repo/src/main.ts", execPath: () => dirMixFix.denoBin },
      env: doctorEnv(dirMixFix),
      http: createFakeHttp(),
      now: () => NOW,
    });
    expect(dirMixRes.code, dirMixRes.stderr).toBe(0);
    expect(dirMixHost.calls.some((c) => c.program === "elixir")).toBe(false);
  });
});
