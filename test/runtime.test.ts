import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { ExecHost } from "../src/exec.ts";
import {
  probeRuntime,
  type RuntimeObservation,
  type RuntimePolicy,
  RuntimeProbeError,
  verifyRuntime,
} from "../src/runtime.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "superman-runtime-"));
  directories.push(path);
  return path;
}

function policy(overrides: Partial<RuntimePolicy> = {}): RuntimePolicy {
  return {
    denoVersion: "2.9.8",
    denoBinarySha256: sha("the pinned deno\n"),
    nodeMajor: "26",
    entrypoint: "src/main.ts",
    ...overrides,
  };
}

function observation(overrides: Partial<RuntimeObservation> = {}): RuntimeObservation {
  return {
    denoVersion: "2.9.8",
    v8: "14.2.231.9",
    typescript: "5.9.2",
    executableSha256: sha("the pinned deno\n"),
    form: "source",
    mainModule: "file:///repo/src/main.ts",
    execPath: "/opt/deno",
    nodeVersion: "v26.0.0",
    nodeDenoGlobal: "undefined",
    ...overrides,
  };
}

test("a complete source observation of the pinned Deno and real Node is accepted", () => {
  expect(verifyRuntime(policy(), observation())).toEqual({
    failures: [],
    unarmed: [{ check: "runtime-digests", reason: "config/capability/env/declaration digests are not declared" }],
  });
});

test.each<[string, Partial<RuntimeObservation>, string]>([
  ["a wrong Deno version", { denoVersion: "2.9.7" }, "deno version is 2.9.7, expected 2.9.8"],
  ["a missing Deno version", { denoVersion: undefined }, "deno version evidence is missing"],
  ["a wrong executable digest", { executableSha256: sha("other") }, "deno executable digest is"],
  ["a missing executable digest", { executableSha256: undefined }, "deno executable digest is missing"],
  ["an unknown runtime form", { form: "unknown" }, "runtime form is unknown"],
  [
    "a compiled runtime",
    { form: "compiled", mainModule: "file:///repo/superman", execPath: "/repo/superman" },
    "compiled runtime identity is not admitted",
  ],
  ["a missing source entrypoint", { mainModule: undefined }, "source runtime entrypoint is missing"],
  [
    "a source entrypoint other than the selected one",
    { mainModule: "file:///repo/src/other.ts" },
    "source runtime entrypoint is file:///repo/src/other.ts, expected src/main.ts",
  ],
  [
    "a source entrypoint that is the executable",
    { mainModule: "file:///opt/deno", execPath: "/opt/deno" },
    "source runtime entrypoint is the executable",
  ],
  ["a missing V8 version", { v8: undefined }, "deno V8 version evidence is missing"],
  ["a missing bundled TypeScript", { typescript: undefined }, "deno bundled TypeScript version evidence is missing"],
  ["a wrong Node major", { nodeVersion: "v25.0.0" }, "Node tool host is v25.0.0, expected major 26"],
  ["a missing Node version", { nodeVersion: undefined }, "Node tool host version evidence is missing"],
  ["a missing Node identity probe", { nodeDenoGlobal: undefined }, "Node tool host identity probe is missing"],
  [
    "a Deno Node-compatibility shim named node",
    { nodeDenoGlobal: "object" },
    "Node tool host exposes deno; it is a deno shim, not real Node",
  ],
])("verifyRuntime refuses %s", (_name, override, message) => {
  expect(verifyRuntime(policy(), observation(override)).failures.some((failure: string) => failure.includes(message))).toBe(
    true,
  );
});

test("a declared digest is required and must match", () => {
  const declared = policy({ digests: [{ name: "config", path: "deno.json", sha256: sha("config") }] });
  expect(verifyRuntime(declared, observation()).failures).toEqual(["runtime digest config is missing"]);
  expect(verifyRuntime(declared, observation({ digests: { config: sha("other") } })).failures).toEqual([
    "runtime digest config differs",
  ]);
  expect(verifyRuntime(declared, observation({ digests: { config: sha("config") } })).failures).toEqual([]);
});

test("an undeclared digest set is reported as unarmed, not as a pass", () => {
  expect(verifyRuntime(policy(), observation()).unarmed).toEqual([
    { check: "runtime-digests", reason: "config/capability/env/declaration digests are not declared" },
  ]);
});

type Route = {
  program: string;
  args?: string[];
  startsWith?: string;
  stdout?: string;
  stderr?: string;
  code?: number;
  missing?: boolean;
};

function fakeHost(routes: Route[]): { host: ExecHost; calls: { program: string; args: string[] }[] } {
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
      if (!route) throw Object.assign(new Error(`unexpected ${program} ${options.args.join(" ")}`), { code: "ENOENT" });
      if (route.missing) throw Object.assign(new Error(`missing ${program}`), { name: "NotFound" });
      this.route = route;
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
    host: { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" },
    calls,
  };
}

function runtimeFixture(denoText = "the pinned deno\n", extra: Record<string, unknown> = {}): string {
  const root = directory();
  mkdirSync(join(root, ".superman", "ci"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export {};\n");
  writeFileSync(
    join(root, ".superman", "ci", "tool-assets.json"),
    JSON.stringify({ deno: { version: "2.9.8", "test-platform": { binarySha256: sha(denoText) }, ...extra } }),
  );
  writeFileSync(join(root, "deno"), denoText);
  return root;
}

const DENO_VERSION = "deno 2.9.8 (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n";

function routes(overrides: Route[] = []): Route[] {
  return [
    { program: "deno", args: ["--version"], stdout: DENO_VERSION },
    {
      program: "deno",
      startsWith: "eval",
      stdout: '{"main":"file:///repo/src/main.ts","exec":"/opt/deno"}\n',
    },
    { program: "node", args: ["--version"], stdout: "v26.0.0\n" },
    { program: "node", args: ["-p", "typeof Deno"], stdout: "undefined\n" },
    ...overrides,
  ];
}

async function probe(root: string, host: ExecHost, denoBin = join(root, "deno")) {
  return probeRuntime({
    cwd: root,
    env: { SUPERMAN_DENO_BIN: denoBin, SUPERMAN_NODE_BIN: "node" },
    host,
    platform: "test-platform",
    nodeMajor: "26",
  });
}

test("the probe accepts actual Deno and real Node and records the evidence", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes());
  const result = await probe(root, fake.host);
  expect(result.check).toEqual({
    failures: [],
    unarmed: [{ check: "runtime-digests", reason: "config/capability/env/declaration digests are not declared" }],
  });
  expect(result.observed).toMatchObject({
    denoVersion: "2.9.8",
    v8: "14.2.231.9",
    typescript: "5.9.2",
    form: "source",
    nodeVersion: "v26.0.0",
    nodeDenoGlobal: "undefined",
  });
  expect(fake.calls.some((call) => call.args.some((arg) => /install|upgrade/u.test(arg)))).toBe(false);
  expect(fake.calls.some((call) => call.args.some((arg) => arg.startsWith("--allow")))).toBe(false);
});

test("a Deno Node-compatibility shim named node is refused", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes([{ program: "node", args: ["-p", "typeof Deno"], stdout: "object\n" }]));
  const result = await probe(root, fake.host);
  expect(result.check.failures).toContain("Node tool host exposes deno; it is a deno shim, not real Node");
});

test("a Node binary named deno is refused", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes([{ program: "deno", args: ["--version"], stdout: "v26.0.0\n" }]));
  const result = await probe(root, fake.host);
  expect(result.check.failures).toContain("deno version evidence is missing");
});

test("a compiled runtime form is refused at doctor scope", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(
    routes([
      { program: "deno", startsWith: "eval", stdout: '{"main":"file:///repo/superman","exec":"/repo/superman"}\n' },
    ]),
  );
  const result = await probe(root, fake.host);
  expect(result.check.failures).toContain("compiled runtime identity is not admitted (ticket 33)");
});

test("a missing or mismatched runtime is a probe failure, not an install", async () => {
  const root = runtimeFixture();
  await expect(probe(root, fakeHost(routes()).host, join(root, "absent-deno"))).rejects.toThrow(
    "deno runtime is missing",
  );
  const missing = fakeHost(routes([{ program: "deno", args: ["--version"], missing: true }]));
  await expect(probe(root, missing.host)).rejects.toBeInstanceOf(RuntimeProbeError);
});

test("declared config, environment and declaration digests are checked from the fixture", async () => {
  const root = runtimeFixture("the pinned deno\n", {
    digests: [
      { name: "config", path: "deno.json", sha256: sha('{"tasks":{}}') },
      { name: "env", path: ".superman/runtime-env.json", sha256: sha('{"PATH":"/bin"}') },
      { name: "declaration", path: "types.d.ts", sha256: sha("declare const x: 1;\n") },
      { name: "capability", path: ".superman/runtime-capabilities.json", sha256: sha('{"allow":["read"]}') },
    ],
  });
  writeFileSync(join(root, "deno.json"), '{"tasks":{}}');
  writeFileSync(join(root, "types.d.ts"), "declare const x: 1;\n");
  writeFileSync(join(root, ".superman", "runtime-capabilities.json"), '{"allow":["read"]}');
  const fake = fakeHost(routes());
  const result = await probe(root, fake.host);
  expect(result.check.failures).toEqual(["runtime digest env is missing"]);
  mkdirSync(join(root, ".superman"), { recursive: true });
  writeFileSync(join(root, ".superman", "runtime-env.json"), '{"PATH":"/bin"}');
  const complete = await probe(root, fakeHost(routes()).host);
  expect(complete.check).toEqual({ failures: [], unarmed: [] });
});
