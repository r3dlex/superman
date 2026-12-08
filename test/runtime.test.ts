import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { ExecHost } from "../src/exec.ts";
import {
  probeRuntime,
  type RuntimeObservation,
  type RuntimePolicy,
  RuntimeProbeError,
  verifyRuntime,
} from "../src/runtime.ts";
import { hangingChild } from "./helpers/hangingChild.ts";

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
  expect(
    verifyRuntime(policy(), observation(override)).failures.some((failure: string) => failure.includes(message)),
  ).toBe(true);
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
  hang?: boolean;
};

type FakeIdentity = {
  mainModule?: string;
  execPath?: (() => string) | undefined;
  standalone?: boolean;
};

function identityFor(root: string, overrides: FakeIdentity = {}): FakeIdentity {
  return {
    mainModule: "file:///repo/src/main.ts",
    execPath: () => join(root, "deno"),
    ...overrides,
  };
}

function fakeHost(
  routes: Route[],
  identity: FakeIdentity = {},
): { host: ExecHost; calls: { program: string; args: string[] }[] } {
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
      if (this.route.hang) return hangingChild();
      return {
        pid: 1,
        stdout: stream(this.route.stdout ?? ""),
        stderr: stream(this.route.stderr ?? ""),
        status: Promise.resolve({ code: this.route.code ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  const host = {
    Command: FakeCommand as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
    ...(identity.mainModule !== undefined ? { mainModule: identity.mainModule } : {}),
    ...(identity.execPath !== undefined ? { execPath: identity.execPath } : {}),
    ...(identity.standalone !== undefined ? { build: { standalone: identity.standalone } } : {}),
  } as unknown as ExecHost;
  return { host, calls };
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
    // Real `deno eval` always sees `$deno$eval.mts`, never the caller's mainModule.
    // Keeping this realistic route lets G9's base replay fail with an AssertionError
    // instead of an uncaught probe error while candidate asserts `deno eval` is never called.
    { program: "deno", startsWith: "eval", stdout: '{"main":"file:///tmp/$deno$eval.mts","exec":"/opt/deno"}\n' },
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
  const fake = fakeHost(routes(), identityFor(root));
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
    execPath: join(root, "deno"),
    nodeVersion: "v26.0.0",
    nodeDenoGlobal: "undefined",
  });
  expect(fake.calls.some((call) => call.args.some((arg) => /install|upgrade/u.test(arg)))).toBe(false);
  expect(fake.calls.some((call) => call.args.some((arg) => arg.startsWith("--allow")))).toBe(false);
  expect(fake.calls.some((call) => call.program.endsWith("deno") && call.args[0] === "eval")).toBe(false);
});

test("a symlinked execPath or SUPERMAN_DENO_BIN resolving to the same binary is accepted", async () => {
  const root = runtimeFixture();
  const denoBin = join(root, "deno");
  mkdirSync(join(root, "link"));
  const denoLink = join(root, "link", "deno");
  symlinkSync(denoBin, denoLink);

  const linkExec = await probe(root, fakeHost(routes(), identityFor(root, { execPath: () => denoLink })).host, denoBin);
  expect(linkExec.check.failures).toEqual([]);

  const linkEnv = await probe(root, fakeHost(routes(), identityFor(root, { execPath: () => denoBin })).host, denoLink);
  expect(linkEnv.check.failures).toEqual([]);
});

test("an execPath pointing at a different file or missing path is refused", async () => {
  const root = runtimeFixture();
  const denoBin = join(root, "deno");
  const otherBin = join(root, "other-deno");
  writeFileSync(otherBin, "the pinned deno\n");

  const different = await probe(root, fakeHost(routes(), identityFor(root, { execPath: () => otherBin })).host);
  expect(different.check.failures).toEqual([`deno executable ${otherBin} does not match SUPERMAN_DENO_BIN ${denoBin}`]);

  const missingPath = join(root, "no-such-deno");
  const missing = await probe(root, fakeHost(routes(), identityFor(root, { execPath: () => missingPath })).host);
  expect(missing.check.failures).toEqual([
    `deno executable ${missingPath} does not match SUPERMAN_DENO_BIN ${denoBin}`,
  ]);
});

test("a Deno Node-compatibility shim named node is refused", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(
    routes([{ program: "node", args: ["-p", "typeof Deno"], stdout: "object\n" }]),
    identityFor(root),
  );
  const result = await probe(root, fake.host);
  expect(result.check.failures).toContain("Node tool host exposes deno; it is a deno shim, not real Node");
});

test("a Node binary named deno is refused", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes([{ program: "deno", args: ["--version"], stdout: "v26.0.0\n" }]), identityFor(root));
  const result = await probe(root, fake.host);
  expect(result.check.failures).toContain("deno version evidence is missing");
});

test("a compiled runtime form is refused at doctor scope", async () => {
  const root = runtimeFixture();
  const matchingExec = fakeHost(routes(), { mainModule: "file:///repo/superman", execPath: () => "/repo/superman" });
  const first = await probe(root, matchingExec.host);
  expect(first.check.failures).toContain("compiled runtime identity is not admitted (ticket 33)");

  // In Deno 2.x compiled binaries, Deno.mainModule stays a virtual source path while Deno.build.standalone is true.
  const standalone = fakeHost(routes(), identityFor(root, { standalone: true }));
  const second = await probe(root, standalone.host);
  expect(second.check.failures).toContain("compiled runtime identity is not admitted (ticket 33)");

  const bareExec = fakeHost(routes(), { mainModule: "/repo/superman", execPath: () => "/repo/superman" });
  const third = await probe(root, bareExec.host);
  expect(third.check.failures).toContain("compiled runtime identity is not admitted (ticket 33)");
});

test("a missing or mismatched runtime is a probe failure, not an install", async () => {
  const root = runtimeFixture();
  await expect(probe(root, fakeHost(routes(), identityFor(root)).host, join(root, "absent-deno"))).rejects.toThrow(
    "deno runtime is missing",
  );
  const missing = fakeHost(routes([{ program: "deno", args: ["--version"], missing: true }]), identityFor(root));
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
  const fake = fakeHost(routes(), identityFor(root));
  const result = await probe(root, fake.host);
  expect(result.check.failures).toEqual(["runtime digest env is missing"]);
  mkdirSync(join(root, ".superman"), { recursive: true });
  writeFileSync(join(root, ".superman", "runtime-env.json"), '{"PATH":"/bin"}');
  const complete = await probe(root, fakeHost(routes(), identityFor(root)).host);
  expect(complete.check).toEqual({ failures: [], unarmed: [] });
});

test("a missing tool-assets policy is a probe failure", async () => {
  const root = directory();
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export {};\n");
  await expect(
    probeRuntime({
      cwd: root,
      env: { SUPERMAN_DENO_BIN: join(root, "deno") },
      host: fakeHost(routes()).host,
      platform: "test-platform",
      nodeMajor: "26",
    }),
  ).rejects.toThrow("tool-assets.json is missing or invalid");
});

test("a tool-assets policy without a deno pin is a probe failure", async () => {
  const root = directory();
  mkdirSync(join(root, ".superman", "ci"), { recursive: true });
  writeFileSync(join(root, ".superman", "ci", "tool-assets.json"), JSON.stringify({ deno: { version: "2.9.8" } }));
  await expect(
    probeRuntime({
      cwd: root,
      env: { SUPERMAN_DENO_BIN: join(root, "deno") },
      host: fakeHost(routes()).host,
      platform: "test-platform",
      nodeMajor: "26",
    }),
  ).rejects.toThrow("deno pin is missing from tool-assets.json");
});

test("a deno --version that exits nonzero is a probe failure", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes([{ program: "deno", args: ["--version"], code: 1 }]));
  await expect(probe(root, fake.host)).rejects.toThrow("deno --version failed");
});

test("an execPath failure during in-process runtime identity probe is a probe failure", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes(), {
    mainModule: "file:///repo/src/main.ts",
    execPath() {
      throw new Error("permission denied");
    },
  });
  const outcome = await probe(root, fake.host).then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(outcome).toContain("deno runtime identity probe failed");
});

test("a probe without an in-process main module reports an unknown form", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes(), { execPath: () => join(root, "deno") });
  const result = await probe(root, fake.host);
  expect(result.check.failures).toEqual(["runtime form is unknown"]);
});

test("a probe without an in-process execPath reports an unknown form", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes(), { mainModule: "file:///repo/src/main.ts" });
  const result = await probe(root, fake.host);
  expect(result.check.failures).toEqual(["runtime form is unknown"]);
});

test("a relative main module is an unknown form", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes(), identityFor(root, { mainModule: "src/main.ts" }));
  const result = await probe(root, fake.host);
  expect(result.check.failures).toEqual(["runtime form is unknown"]);
});

test("a source entrypoint that is not a source file is refused", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes(), identityFor(root, { mainModule: "file:///repo/src/main.txt" }));
  const result = await probe(root, fake.host);
  expect(result.check.failures).toEqual(["source runtime entrypoint is not a source file"]);
});

test("an invalid file URL main module is refused without a throw", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes(), identityFor(root, { mainModule: "file://%" }));
  const result = await probe(root, fake.host);
  expect(result.check.failures).toEqual(["source runtime entrypoint is not a source file"]);
});

test("an undeclared entrypoint skips the entrypoint comparison", () => {
  expect(verifyRuntime(policy({ entrypoint: undefined }), observation()).failures).toEqual([]);
});

test("a declared digest with a malformed entry is ignored and the valid one is checked", async () => {
  const root = runtimeFixture("the pinned deno\n", {
    digests: [{ name: "entry", path: "src/main.ts", sha256: sha("export {};\n") }, { name: "broken" }],
  });
  const result = await probe(root, fakeHost(routes(), identityFor(root)).host);
  expect(result.check.failures).toEqual([]);
  expect(result.observed.digests).toEqual({ entry: sha("export {};\n") });
});

test("an empty digest declaration is unarmed", async () => {
  const root = runtimeFixture("the pinned deno\n", { digests: [] });
  const result = await probe(root, fakeHost(routes(), identityFor(root)).host);
  expect(result.check.unarmed).toEqual([
    { check: "runtime-digests", reason: "config/capability/env/declaration digests are not declared" },
  ]);
});

test("a missing Node tool host is a probe failure", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes([{ program: "node", args: ["--version"], missing: true }]), identityFor(root));
  await expect(probe(root, fake.host)).rejects.toThrow("Node tool host is missing");
});

test("a Node --version that exits nonzero is a probe failure", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes([{ program: "node", args: ["--version"], code: 1 }]), identityFor(root));
  await expect(probe(root, fake.host)).rejects.toThrow("Node --version failed");
});

test("a Node identity probe that exits nonzero is a probe failure", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes([{ program: "node", args: ["-p", "typeof Deno"], code: 1 }]), identityFor(root));
  await expect(probe(root, fake.host)).rejects.toThrow("Node tool host identity probe failed");
});

test("the Node probe falls back to the node executable", async () => {
  const root = runtimeFixture();
  const fake = fakeHost(routes(), identityFor(root));
  const result = await probeRuntime({
    cwd: root,
    env: { SUPERMAN_DENO_BIN: join(root, "deno") },
    host: fake.host,
    platform: "test-platform",
    nodeMajor: "26",
  });
  expect(result.check.failures).toEqual([]);
  expect(result.observed.nodeVersion).toBe("v26.0.0");
});

test("runtime probes bound hanging deno and node subprocesses with explicit timeouts", async () => {
  vi.useFakeTimers();
  try {
    const root = runtimeFixture();
    const fakeDeno = fakeHost(routes([{ program: "deno", args: ["--version"], hang: true }]), identityFor(root));
    const pendingDeno = probe(root, fakeDeno.host).then(
      () => "ok" as const,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(120_000);
    const denoOutcome = await Promise.race([pendingDeno, Promise.resolve("hung" as const)]);
    expect(denoOutcome).toBeInstanceOf(RuntimeProbeError);

    const fakeNode = fakeHost(
      routes([{ program: "node", args: ["-p", "typeof Deno"], hang: true }]),
      identityFor(root),
    );
    const pendingNode = probe(root, fakeNode.host).then(
      () => "ok" as const,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(120_000);
    const nodeOutcome = await Promise.race([pendingNode, Promise.resolve("hung" as const)]);
    expect(nodeOutcome).toBeInstanceOf(RuntimeProbeError);

    const fakeNodeVersion = fakeHost(routes([{ program: "node", args: ["--version"], hang: true }]), identityFor(root));
    const pendingNodeVersion = probe(root, fakeNodeVersion.host).then(
      () => "ok" as const,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(120_000);
    const nodeVersionOutcome = await Promise.race([pendingNodeVersion, Promise.resolve("hung" as const)]);
    expect(nodeVersionOutcome).toBeInstanceOf(RuntimeProbeError);
  } finally {
    vi.useRealTimers();
  }
});

test("probeRuntime reports tool-assets versions and refuses non-object tool-assets.json", async () => {
  const root = runtimeFixture();
  writeFileSync(
    join(root, ".superman", "ci", "tool-assets.json"),
    JSON.stringify({
      archgate: { version: "0.61.0" },
      trivy: { version: "0.76.1" },
      note: "ignored",
      empty: {},
      deno: { version: "2.9.8", "test-platform": { binarySha256: sha("the pinned deno\n") } },
    }),
  );
  const result = await probe(root, fakeHost(routes(), identityFor(root)).host);
  expect((result as unknown as { assetVersions?: Record<string, string> }).assetVersions).toStrictEqual({
    archgate: "0.61.0",
    trivy: "0.76.1",
    deno: "2.9.8",
  });

  writeFileSync(join(root, ".superman", "ci", "tool-assets.json"), "[]");
  await expect(probe(root, fakeHost(routes(), identityFor(root)).host)).rejects.toThrow(
    "tool-assets.json is missing or invalid",
  );
});
