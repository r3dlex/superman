import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { ExecHost } from "../src/exec.ts";
import { collectCoverage } from "../src/gates/coverage/collector.ts";
import { CONVERSION_HOST, PRODUCT_TEST_HOST } from "../src/gates/coverage/hosts.ts";
import { affectedTestConfig } from "./support/affectedEnv.ts";
import {
  type CoverageDocument,
  coverageDocument,
  coverageMetrics,
  denoScope,
  expectedInputsHash,
  ownedDirectory,
  PINNED_PACKAGES,
  PINNED_TOOLS,
  readJsonFile,
  reportDirectories,
  writeCoverageReports,
  writeInstalledPackages,
  writeTree,
} from "./support/coverageFixture.ts";
import { type Call, type Reply, type Row, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 1_260_000, hookTimeout: 1_260_000 });

const REVISION = "a".repeat(40);
const COLLECTOR = resolve(import.meta.dirname, "../src/gates/coverage/collector.ts");
const RUNTIME = "/opt/runtime/deno";
const TOTALS = coverageMetrics(10);
const FULL = TOTALS.lines;
const TIME_LIMIT_MS = 20 * 60 * 1000;
const NOTHING = { total: 0, covered: 0, skipped: 0, pct: 100 };

const isGit = (command: string) => (call: Call) => call.program === "git" && call.args[0] === command;
const isVersion = (call: Call) => call.program === "node" && call.args[0] === "--version";
const isEmit = (call: Call) => call.program === RUNTIME && call.args[0] === "cache";
const isDenoSuite = (call: Call) => call.args[0] === "--test" && call.args.includes("lib/tests/member.test.ts");
const isNodeSuite = (call: Call) => call.args[0] === "--test" && call.args.includes(".superman/ci/tool.test.ts");
const isProductSuite = (call: Call) => call.args[2] === PRODUCT_TEST_HOST;
const isConversion = (call: Call) => call.args[2] === CONVERSION_HOST;

const SOURCES: Record<string, string> = {
  "src/a.ts": "export const a = 1;\n",
  "test/a.test.ts": "export {};\n",
  ".superman/ci/tool.ts": "export {};\n",
  ".superman/ci/tool.test.ts": "export {};\n",
  "lib/member.ts": "export {};\n",
  "lib/tests/member.test.ts": "export {};\n",
};

type Fixture = {
  policy?: CoverageDocument;
  bootstrap?: CoverageDocument;
  bootstrapKeys?: CoverageDocument;
  devDependencies?: Record<string, string>;
  installed?: Record<string, string>;
  sources?: Record<string, string>;
  declaredEnv?: string[];
};

const INVENTORIED = { node: [".superman/ci/tool.ts"], product: ["src/a.ts"], deno: ["lib/member.ts"] };

type InventoryName = keyof typeof INVENTORIED;

type Reports = Partial<Record<InventoryName, unknown>>;

function during(matches: (call: Call) => boolean, effect: (call: Call) => void, reply: Reply = {}): Row {
  return [
    matches,
    (call: Call) => {
      effect(call);
      return reply;
    },
  ];
}

function converts(
  root: string,
  reports: Reports,
  total: unknown = TOTALS,
  files: typeof INVENTORIED = INVENTORIED,
): Row {
  const inventories = (Object.keys(reports) as InventoryName[]).map((name) => ({
    name,
    files: files[name],
    total: reports[name],
  }));
  return during(isConversion, () => writeCoverageReports(root, inventories, total));
}

type Status = { code: number; signal: string | null };
type Child = { status: Promise<Status>; kill(signal: string): void };
type Fate = (child: Child) => Child;

const killed: Fate = (child) => ({ ...child, status: Promise.resolve({ code: 137, signal: "SIGKILL" }) });

function hanging(events: string[]): Fate {
  return (child) => {
    let stop: (status: Status) => void = () => {};
    const status = new Promise<Status>((resolve) => {
      stop = resolve;
    });
    queueMicrotask(() => {
      vi.advanceTimersByTime(TIME_LIMIT_MS - 1);
      events.push("still running just before the limit");
      vi.advanceTimersByTime(1);
    });
    return {
      ...child,
      status,
      kill(signal) {
        events.push("stopped");
        stop({ code: 143, signal });
      },
    };
  };
}

function befalling(host: ExecHost, matches: (call: Call) => boolean, fate: Fate): ExecHost {
  type Launcher = new (program: string, options: { args: string[] }) => { spawn(): Child };
  const Command = class extends (host.Command as unknown as Launcher) {
    private readonly met: boolean;
    constructor(program: string, options: { args: string[] }) {
      super(program, options);
      this.met = matches({ program, args: options.args } as Call);
    }
    override spawn(): Child {
      const child = super.spawn();
      return this.met ? fate(child) : child;
    }
  };
  return { ...host, Command: Command as unknown as ExecHost["Command"] };
}

function createFixture(fixture: Fixture = {}) {
  const root = ownedDirectory("superman-coverage-collector-");
  const tracked = {
    ...(fixture.sources ?? SOURCES),
    "package.json": JSON.stringify({ devDependencies: { ...PINNED_PACKAGES, ...fixture.devDependencies } }),
    ".superman/ci/coverage.json": JSON.stringify(coverageDocument({ deno: denoScope(), ...fixture.policy })),
    ".superman/ci/bootstrap.json": JSON.stringify({
      tools: { ...PINNED_TOOLS, ...fixture.bootstrap },
      test: { files: ["test/**/*.test.ts", "src/**/*.test.ts"] },
      ...fixture.bootstrapKeys,
    }),
  };
  writeTree(root, tracked);
  writeInstalledPackages(root, { ...PINNED_PACKAGES, ...fixture.installed });
  if (fixture.declaredEnv) {
    const { gates, ...config } = affectedTestConfig();
    writeTree(root, {
      "superman.config.json": JSON.stringify({ ...config, gates: { ...gates, env: fixture.declaredEnv } }),
    });
  }
  const collect = async (
    rows: Row[] = [],
    options: {
      mode?: "full" | "incremental" | "nightly";
      env?: Record<string, string>;
      identity?: Record<string, unknown>;
      fate?: [matches: (call: Call) => boolean, fate: Fate];
    } = {},
  ) => {
    const table: Row[] = [
      ...rows,
      [isGit("rev-parse"), { stdout: `${REVISION}\n` }],
      [isGit("ls-files"), { stdout: `${Object.keys(tracked).join("\0")}\0` }],
      [isVersion, { stdout: "v26.5.0\n" }],
      [isEmit, {}],
      [isDenoSuite, {}],
      [isNodeSuite, {}],
      [isProductSuite, {}],
      converts(root, { node: TOTALS, product: TOTALS, deno: TOTALS }),
    ];
    const { host, calls } = responderHost(table);
    const identity = { execPath: () => RUNTIME, version: { deno: "2.9.9" }, ...options.identity };
    const [matches, fate] = options.fate ?? [() => false, killed];
    const result = await collectCoverage({
      cwd: root,
      mode: options.mode ?? "full",
      host: { ...befalling(host, matches, fate), ...identity } as ExecHost,
      env: options.env ?? { PATH: "/usr/bin" },
    });
    return { ...result, calls, tools: calls.filter((call) => call.program !== "git") };
  };
  return { root, tracked, collect };
}

function reportDirectory(root: string): string {
  const [directory] = reportDirectories(root);
  if (!directory) throw new Error("the collector created no report directory");
  return directory;
}

function payloadOf(calls: readonly Call[], matches: (call: Call) => boolean): Record<string, unknown> {
  return JSON.parse(calls.find(matches)?.stdin ?? "null") as Record<string, unknown>;
}

describe("collectCoverage", () => {
  test("writes one passing receipt that binds the revision, the inputs, the tools and every inventory", async () => {
    const { root, tracked, collect } = createFixture();
    const result = await collect();
    const directory = reportDirectory(root);
    expect(result).toMatchObject({ code: 0, stderr: "", receipt: join(directory, "coverage-receipt.json") });
    expect(result.stdout).toBe(
      `Coverage execution: full request; uncached full\nCoverage reports: ${directory}\nCoverage: pass (every inventory reaches its declared floors; target 100%)\n`,
    );
    expect(readFileSync(result.receipt as string, "utf8")).toBe(
      `${JSON.stringify(
        {
          schema: "superman.coverage/1",
          mergeAuthority: "none",
          requestedMode: "full",
          execution: "full",
          cachedFiles: 0,
          fallbackReason: null,
          evaluatedSha: REVISION,
          platform: `${process.platform}-${process.arch}`,
          minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
          target: 100,
          testConcurrency: 2,
          inputsHash: expectedInputsHash(root, REVISION, Object.keys(tracked)),
          sources: [".superman/ci/tool.ts", "lib/member.ts", "src/a.ts"],
          collector: {
            file: relative(root, COLLECTOR),
            sha256: createHash("sha256").update(readFileSync(COLLECTOR)).digest("hex"),
          },
          tools: {
            node: "v26.5.0",
            deno: "2.9.9",
            c8: "12.0.0",
            vitest: "5.1.2",
            coverageV8: "5.1.2",
            conversion: "ast-v8-to-istanbul (locked, Node conversion host)",
          },
          inventories: {
            deno: { files: 1, total: TOTALS },
            product: { files: 1, total: TOTALS },
            node: { files: 1, total: TOTALS },
          },
          candidateMeasurement: null,
          denoMeasurement: null,
          total: TOTALS,
          carriedObligations: [],
          verdict: "pass",
        },
        null,
        2,
      )}\n`,
    );
  });

  test("runs the emit, each suite and the conversion once, in order, with their inputs", async () => {
    const { root, tracked, collect } = createFixture();
    const { tools } = await collect();
    expect(tools.map((call: Call) => [call.program, ...call.args.slice(0, 1)])).toEqual([
      ["node", "--version"],
      [RUNTIME, "cache"],
      ["node", "--test"],
      ["node", "--test"],
      ["node", "--input-type=module"],
      ["node", "--input-type=module"],
    ]);
    expect(tools.map((call: Call) => call.cwd)).toEqual(tools.map(() => root));
    const [, emit, denoSuite, nodeSuite, productSuite, conversion] = tools as [Call, Call, Call, Call, Call, Call];
    expect(emit.args).toEqual([
      "cache",
      "--no-config",
      "--no-lock",
      "--no-npm",
      "--no-remote",
      join(root, "lib/member.ts"),
    ]);
    expect(denoSuite.args).toEqual([
      "--test",
      "--test-concurrency=2",
      "--test-reporter=tap",
      "lib/tests/member.test.ts",
    ]);
    expect(nodeSuite.args).toEqual([
      "--test",
      "--test-concurrency=2",
      "--test-reporter=tap",
      ".superman/ci/tool.test.ts",
    ]);
    expect(productSuite.args).toEqual(["--input-type=module", "--eval", PRODUCT_TEST_HOST]);
    expect(conversion.args).toEqual(["--input-type=module", "--eval", CONVERSION_HOST]);
    const work = dirname(emit.env?.DENO_DIR ?? "");
    expect(payloadOf(tools, isProductSuite)).toEqual({
      tests: ["test/a.test.ts"],
      include: ["src/a.ts"],
      reportsDirectory: join(work, "product"),
      output: join(work, "product.json"),
    });
    expect(payloadOf(tools, isConversion)).toEqual({
      root,
      output: reportDirectory(root),
      tracked: Object.keys(tracked),
      allowed: [
        ".superman/ci/tool.ts",
        "src/a.ts",
        "lib/member.ts",
        "test/a.test.ts",
        ".superman/ci/tool.test.ts",
        "lib/tests/member.test.ts",
      ],
      deno: { raw: join(work, "deno-v8"), emitted: join(work, "deno"), files: [join(root, "lib/member.ts")] },
      node: { raw: join(work, "node-v8"), files: [join(root, ".superman/ci/tool.ts")] },
      product: { report: join(work, "product.json"), files: [join(root, "src/a.ts")] },
    });
    expect(denoSuite.env).toMatchObject({ DENO_DIR: join(work, "deno"), DENO_COVERAGE_DIR: join(work, "deno-v8") });
    expect(nodeSuite.env?.NODE_V8_COVERAGE).toBe(join(work, "node-v8"));
  });

  test("gives each child only the coverage settings of its own stage and no caller credentials", async () => {
    const ambient = {
      PATH: "/usr/bin",
      KEPT: "yes",
      GH_TOKEN: "secret",
      GITHUB_TOKEN: "secret",
      GIT_DIR: "/elsewhere",
      RUNNER_TEMP: "/runner",
      SUPERMAN_APP_ID: "1",
      SUPERMAN_JOB: "bootstrap",
      SUPERMAN_DENO_BIN: "/opt/deno",
      HEAD_SHA: "b",
      NODE_OPTIONS: "--import=/evil.mjs",
      NODE_TEST_CONTEXT: "child-v8",
      NODE_V8_COVERAGE: "/ambient",
      DENO_COVERAGE_DIR: "/ambient",
      DENO_DIR: "/ambient",
    };
    const { root, collect } = createFixture({ declaredEnv: ["KEPT"] });
    const { calls } = await collect([], { env: ambient });
    const git = {
      PATH: "/usr/bin",
      KEPT: "yes",
      SUPERMAN_DENO_BIN: "/opt/deno",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
    };
    const shared = {
      ...git,
      PATH: `${join(root, "node_modules", ".bin")}:/usr/bin`,
      PNPM_CONFIG_IGNORE_PNPMFILE: "true",
      PNPM_CONFIG_IGNORE_SCRIPTS: "true",
      PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
      PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
    };
    const { KEPT: _declared, ...versionProbe } = shared;
    const denoStage = { ...shared, DENO_DIR: expect.any(String), DENO_NO_UPDATE_CHECK: "1", DENO_NO_PACKAGE_JSON: "1" };
    for (const call of calls) {
      const expected = isEmit(call)
        ? denoStage
        : isDenoSuite(call)
          ? { ...denoStage, DENO_COVERAGE_DIR: expect.any(String) }
          : isNodeSuite(call)
            ? { ...shared, NODE_V8_COVERAGE: expect.any(String) }
            : call.program === "git"
              ? git
              : isVersion(call)
                ? versionProbe
                : shared;
      expect(call.env, [call.program, ...call.args].join(" ").slice(0, 60)).toEqual(expected);
      expect(Object.values(call.env ?? {})).not.toContain("/ambient");
    }
  });

  test("starts no measured tool with a caller variable that nobody declared", async () => {
    const { collect } = createFixture();
    const { tools } = await collect([], { env: { PATH: "/usr/bin", CALLER_SETTING: "made-up" } });

    expect(tools.length).toBeGreaterThan(0);
    for (const { program, env } of tools) expect(env, program).not.toHaveProperty("CALLER_SETTING");
  });

  test("hands declared NODE_OPTIONS to the suites, while the folders of the measurement stay its own", async () => {
    const { collect } = createFixture({ declaredEnv: ["NODE_OPTIONS", "NODE_V8_COVERAGE", "DENO_DIR"] });
    const env = { PATH: "/usr/bin", NODE_OPTIONS: "--made-up", NODE_V8_COVERAGE: "/ambient", DENO_DIR: "/ambient" };
    const { tools } = await collect([], { env });

    const suites = tools.filter((call: Call) => isNodeSuite(call) || isDenoSuite(call) || isProductSuite(call));
    expect(suites.map((call: Call) => call.env?.NODE_OPTIONS)).toEqual(["--made-up", "--made-up", "--made-up"]);
    for (const call of tools) expect(Object.values(call.env ?? {})).not.toContain("/ambient");
  });

  test("tells with a failed stage how many variables were left out", async () => {
    const { collect } = createFixture({ declaredEnv: ["DECLARED_SETTING"] });
    const env = { PATH: "/usr/bin", DECLARED_SETTING: "declared value", CALLER_SETTING: "made-up" };

    expect(await collect([[isNodeSuite, { status: 1 }]], { env })).toMatchObject({
      code: 1,
      stderr:
        "Coverage node process tests failed (status=1, signal=null, error.code=null)\n" +
        "1 variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json\n",
    });
  });

  test("refuses a configuration with a name no tool may get before any process starts", async () => {
    const { collect } = createFixture({ declaredEnv: ["GH_SETTING"] });

    expect(await collect()).toMatchObject({
      code: 2,
      stderr: "superman.config.json: /gates/env/0: GH_SETTING belongs to a group no tool receives\n",
      calls: [],
    });
  });

  test("refuses pending config/lock pair markers when superman.config.json is absent before any process starts", async () => {
    for (const marker of ["superman.config.json.tmp", "superman.lock.json.tmp", "superman.config.json.bak"] as const) {
      const { root, collect } = createFixture();
      expect(existsSync(join(root, "superman.config.json"))).toBe(false);
      writeFileSync(join(root, marker), "{}");
      expect(await collect(), marker).toMatchObject({
        code: 2,
        stdout: "",
        stderr: `superman.config.json: ${marker} is pending from an interrupted init, so the config/lock pair is refused until a full, valid superman init completes it; do not commit the untracked temp\n`,
        calls: [],
      });

      const brokenFixture = createFixture();
      symlinkSync("missing.json", join(brokenFixture.root, marker));
      expect(await brokenFixture.collect(), `broken-${marker}`).toMatchObject({
        code: 2,
        stdout: "",
        stderr: `superman.config.json: ${marker} is pending from an interrupted init, so the config/lock pair is refused until a full, valid superman init completes it; do not commit the untracked temp\n`,
        calls: [],
      });
    }
  });

  test("measures without a deno inventory and starts no deno process", async () => {
    const { "lib/member.ts": _member, ...sources } = SOURCES;
    const { root, collect } = createFixture({ policy: { deno: undefined }, sources });
    const { code, receipt, tools } = await collect([converts(root, { node: TOTALS, product: TOTALS })]);
    expect(code).toBe(0);
    expect(tools.map((call: Call) => call.program)).toEqual(["node", "node", "node", "node"]);
    expect(payloadOf(tools, isConversion).deno).toBeNull();
    const { inventories, sources: measured } = readJsonFile(receipt as string);
    expect(Object.keys(inventories as object)).toEqual(["product", "node"]);
    expect(measured).toEqual([".superman/ci/tool.ts", "src/a.ts"]);
  });

  test("refuses a deno inventory that declares its own tests before any tool starts", async () => {
    const { root, collect } = createFixture({ policy: { deno: denoScope({ tests: ["lib/tests/*.test.ts"] }) } });
    const { code, stderr, tools } = await collect();
    expect({ code, stderr }).toEqual({ code: 2, stderr: "Coverage deno inventory has unsupported keys: tests\n" });
    expect(tools).toEqual([]);
    expect(existsSync(join(root, ".superman-ci"))).toBe(false);
  });

  test("reports a policy that is not JSON as a misconfiguration", async () => {
    const { root, collect } = createFixture();
    writeTree(root, { ".superman/ci/coverage.json": "{" });
    const { code, stderr, tools } = await collect();
    expect(code).toBe(2);
    expect(stderr).toContain("JSON");
    expect(tools).toEqual([]);
  });

  const hostsWithoutDeno: [string, Record<string, unknown>][] = [
    ["is a compiled superman", { build: { standalone: true } }],
    ["names no executable", { execPath: undefined }],
  ];

  test.each(hostsWithoutDeno)("refuses to measure a deno inventory when the host %s", async (_label, identity) => {
    const { root, collect } = createFixture();
    const { code, stderr, tools } = await collect([], { identity });
    expect({ code, stderr }).toEqual({
      code: 2,
      stderr: "Coverage cannot measure a deno inventory without a deno executable\n",
    });
    expect(tools).toEqual([]);
    expect(existsSync(join(root, ".superman-ci"))).toBe(false);
  });

  test.each(hostsWithoutDeno)("measures the other inventories when the host %s", async (_label, identity) => {
    const { "lib/member.ts": _member, ...sources } = SOURCES;
    const { root, collect } = createFixture({ policy: { deno: undefined }, sources });
    expect((await collect([converts(root, { node: TOTALS, product: TOTALS })], { identity })).code).toBe(0);
  });

  test("runs the tests that the policy lists when it declares no node inventory", async () => {
    const { ".superman/ci/tool.ts": _tool, ...sources } = SOURCES;
    const { root, collect } = createFixture({ policy: { node: undefined }, sources });
    const { code, receipt, tools } = await collect([converts(root, { product: TOTALS, deno: TOTALS })]);
    expect(code).toBe(0);
    expect(tools.some(isNodeSuite)).toBe(true);
    expect(payloadOf(tools, isConversion).node).toBeNull();
    expect(Object.keys(readJsonFile(receipt as string).inventories as object)).toEqual(["deno", "product"]);
  });

  test.each([
    ["matches no file", [".superman/ci/absent-*.test.ts"]],
    ["is empty", []],
    ["is absent", undefined],
  ])("refuses a policy whose list of tests %s when it declares no node inventory", async (_label, tests) => {
    const { ".superman/ci/tool.ts": _tool, ...sources } = SOURCES;
    const { root, collect } = createFixture({ policy: { node: undefined, tests }, sources });
    expect(await collect()).toMatchObject({ code: 1, stderr: "Coverage selects no node tests\n" });
    expect(existsSync(join(root, ".superman-ci"))).toBe(false);
  });

  test.each([
    ["node", [".superman/ci/tool.ts"], "node"],
    ["product", ["src/a.ts"], "product"],
    ["node and product", [".superman/ci/tool.ts", "src/a.ts"], "node, product"],
  ])("refuses declared %s inventories without a source file before any suite starts", async (_label, absent, names) => {
    const sources = Object.fromEntries(Object.entries(SOURCES).filter(([file]) => !absent.includes(file)));
    const { root, collect } = createFixture({ sources });
    const { code, stderr, tools } = await collect();
    expect({ code, stderr }).toEqual({
      code: 1,
      stderr: `Coverage finds no source file of the declared inventory: ${names}\n`,
    });
    expect(tools.map((call: Call) => call.args)).toEqual([["--version"]]);
    expect(existsSync(join(root, ".superman-ci"))).toBe(false);
  });

  test("refuses a source file outside every inventory before any suite starts", async () => {
    const { root, collect } = createFixture({ sources: { ...SOURCES, "tools/stray.ts": "export {};\n" } });
    const { code, stderr, receipt, tools } = await collect();
    expect({ code, stderr, receipt }).toEqual({
      code: 1,
      stderr: "Coverage scope does not model source file: tools/stray.ts\n",
      receipt: undefined,
    });
    expect(tools.map((call: Call) => call.args)).toEqual([["--version"]]);
    expect(existsSync(join(root, ".superman-ci"))).toBe(false);
  });

  test("omits an undeclared product inventory and starts no product test", async () => {
    const { "src/a.ts": _source, ...sources } = SOURCES;
    const { root, collect } = createFixture({ policy: { product: undefined }, sources });
    const { code, receipt, tools } = await collect([converts(root, { node: TOTALS, deno: TOTALS })]);
    expect(code).toBe(0);
    expect(tools.filter(isProductSuite)).toEqual([]);
    expect(Object.keys(readJsonFile(receipt as string).inventories as object)).toEqual(["deno", "node"]);
  });

  test.each([
    ["incremental", "incremental coverage reuse is not activated; no trusted complete coverage ledger"],
    ["nightly", null],
  ] as const)("runs a %s request as an uncached full measurement and says why", async (mode, reason) => {
    const { collect } = createFixture();
    const { code, stdout, receipt } = await collect([], { mode });
    expect(code).toBe(0);
    expect(stdout.split("\n")[0]).toBe(
      `Coverage execution: ${mode} request; uncached full${reason === null ? "" : ` (${reason})`}`,
    );
    expect(readJsonFile(receipt as string)).toMatchObject({
      requestedMode: mode,
      execution: "full",
      cachedFiles: 0,
      fallbackReason: reason,
      sources: [".superman/ci/tool.ts", "lib/member.ts", "src/a.ts"],
    });
  });

  test.each(["node", "product", "deno"] as const)(
    "fails when only the %s inventory is below its floor",
    async (name) => {
      const { root, collect } = createFixture();
      const low = { ...TOTALS, branches: { total: 1000, covered: 899, skipped: 0, pct: 89.9 } };
      const reports = { node: TOTALS, product: TOTALS, deno: TOTALS, [name]: low };
      const { code, stdout, receipt } = await collect([converts(root, reports)]);
      expect(code).toBe(1);
      expect(stdout).toContain(`Coverage below the declared floor: branches 89.9% (${name})\n`);
      expect(stdout).not.toContain("Coverage: pass");
      expect(readJsonFile(receipt as string)).toMatchObject({
        verdict: "fail",
        carriedObligations: [],
        inventories: { [name]: { total: low } },
      });
    },
  );

  test("records the aggregate of the conversion and does not hold it to a floor", async () => {
    const { root, collect } = createFixture();
    const aggregate = { ...TOTALS, lines: { total: 10, covered: 1, skipped: 0, pct: 10 } };
    const { code, receipt } = await collect([
      converts(root, { node: TOTALS, product: TOTALS, deno: TOTALS }, aggregate),
    ]);
    expect(code).toBe(0);
    expect(readJsonFile(receipt as string).total).toEqual(aggregate);
  });

  const refusedCounts: [string, unknown, string][] = [
    ["missing statements", { ...TOTALS, statements: undefined }, "invalid statements counts"],
    [
      "fractional statements",
      { ...TOTALS, statements: { total: 1.5, covered: 1, skipped: 0, pct: 100 } },
      "invalid statements counts",
    ],
    [
      "overfull statements",
      { ...TOTALS, statements: { total: 1, covered: 2, skipped: 0, pct: 100 } },
      "invalid statements counts",
    ],
    [
      "skipped statements",
      { ...TOTALS, statements: { ...FULL, skipped: 1 } },
      "skipped statements counts (1) are forbidden",
    ],
    ["a wrong percentage", { ...TOTALS, lines: { ...FULL, pct: 12 } }, "lines pct 12 disagrees with 10/10"],
    [
      "neither lines nor statements",
      { ...TOTALS, lines: NOTHING, statements: NOTHING },
      "non-empty inventory cannot report 0 lines and 0 statements",
    ],
  ];

  function expectUnmeasured(root: string, result: { code: number; stdout: string; stderr: string; receipt?: string }) {
    const directory = reportDirectory(root);
    expect(result).toMatchObject({ code: 2, receipt: undefined });
    expect(result.stdout).toBe(`Coverage execution: full request; uncached full\nCoverage reports: ${directory}\n`);
    expect(existsSync(join(directory, "coverage-receipt.json"))).toBe(false);
  }

  test.each(refusedCounts)("cannot measure an inventory that reports %s", async (_label, total, reason) => {
    const { root, collect } = createFixture();
    const result = await collect([converts(root, { node: TOTALS, product: total, deno: TOTALS })]);
    expect(result.stderr).toBe(`Coverage report refused: coverage (product): ${reason}\n`);
    expectUnmeasured(root, result);
  });

  test("cannot measure an inventory whose report has no totals", async () => {
    const { root, collect } = createFixture();
    const result = await collect([converts(root, { node: undefined, product: TOTALS, deno: TOTALS })]);
    expect(result.stderr).toMatch(
      /^Coverage report refused: coverage \(node\): invalid lines counts; coverage \(node\): invalid statements counts; /u,
    );
    expectUnmeasured(root, result);
  });

  test("cannot measure an inventory whose report holds another file than the scope", async () => {
    const { root, collect } = createFixture();
    const files = { ...INVENTORIED, product: ["src/other.ts"] };
    const result = await collect([converts(root, { node: TOTALS, product: TOTALS, deno: TOTALS }, TOTALS, files)]);
    expect(result.stderr).toBe(
      "Coverage report refused: coverage (product): unexpected reported file src/other.ts; coverage (product): unloaded or omitted inventoried file missing from denominator: src/a.ts\n",
    );
    expectUnmeasured(root, result);
  });

  test.each([
    ["missing", undefined],
    ["overfull", { total: 1, covered: 2, skipped: 0, pct: 100 }],
    ["skipped", { ...FULL, skipped: 1 }],
  ])("cannot measure an aggregate with %s counts", async (_label, statements) => {
    const { root, collect } = createFixture();
    const reports = { node: TOTALS, product: TOTALS, deno: TOTALS };
    const result = await collect([converts(root, reports, { ...TOTALS, statements })]);
    expect(result.stderr).toBe("Coverage report refused: coverage (aggregate): invalid or skipped statements counts\n");
    expectUnmeasured(root, result);
  });

  test("reports a shortfall with its receipt although another report is refused", async () => {
    const { root, collect } = createFixture();
    const refused = { ...TOTALS, lines: { ...FULL, pct: 12 } };
    const { code, stdout, stderr, receipt } = await collect([
      converts(root, { node: coverageMetrics(8), product: refused, deno: TOTALS }),
    ]);
    expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
    expect(stdout).toContain("\nCoverage below the declared floor: lines 80% (node), ");
    expect(readJsonFile(receipt as string).verdict).toBe("fail");
  });

  test.each([
    ["node", { bootstrap: { node: "25" } }, "node"],
    ["c8 in bootstrap.json", { bootstrap: { c8: "11.0.0" } }, "c8"],
    ["c8 in package.json", { devDependencies: { c8: "11.0.0" } }, "c8"],
    ["c8 in node_modules", { installed: { c8: "11.0.0" } }, "c8"],
    ["vitest in bootstrap.json", { bootstrap: { vitest: "5.0.4" } }, "vitest"],
    ["@vitest/coverage-v8 in bootstrap.json", { bootstrap: { coverageV8: "5.0.4" } }, "@vitest/coverage-v8"],
  ])("refuses a version of %s that differs from the other declarations", async (_label, fixture, tool) => {
    const { root, collect } = createFixture(fixture);
    const result = await collect();
    expect(result).toMatchObject({ code: 2, stderr: `Coverage ${tool} pin mismatch\n` });
    expect(result.tools.map((call: Call) => call.args[0])).toEqual(["--version"]);
    expect(existsSync(join(root, ".superman-ci"))).toBe(false);
  });

  const wrongTools = "tools in .superman/ci/bootstrap.json must be an object";
  const wrongTestFiles = "test.files in .superman/ci/bootstrap.json must be an array of non-empty strings";

  test.each<[string, CoverageDocument, string]>([
    ["no tools", { tools: undefined }, wrongTools],
    ["null as tools", { tools: null }, wrongTools],
    ["one text as tools", { tools: "26" }, wrongTools],
    ["no test section", { test: undefined }, wrongTestFiles],
    ["a test section without files", { test: {} }, wrongTestFiles],
    ["one text as test.files", { test: { files: "test/**/*.test.ts" } }, wrongTestFiles],
    ["a number in test.files", { test: { files: [5] } }, wrongTestFiles],
  ])(
    "reports a bootstrap policy with %s as a misconfiguration before any tool runs",
    async (_label, bootstrapKeys, reason) => {
      const { root, collect } = createFixture({ bootstrapKeys });
      const { code, stderr, calls } = await collect();
      expect({ code, stderr }).toEqual({ code: 2, stderr: `${reason}\n` });
      expect(calls).toEqual([]);
      expect(existsSync(join(root, ".superman-ci"))).toBe(false);
    },
  );

  test("refuses a product inventory whose bootstrap policy lists no test file", async () => {
    const { collect } = createFixture({ bootstrapKeys: { test: { files: [] } } });
    expect(await collect()).toMatchObject({ code: 1, stderr: "Coverage selects no product tests\n" });
  });

  test.each([
    ["an exact pin", "26.5.0", "v26.5.0\n", "v26.5.0"],
    ["a version manager line before the version", "26", "proto v1.2.3 ready\nv26.10.11\n", "v26.10.11"],
  ])("reads the node version with %s", async (_label, node, stdout, recorded) => {
    const { collect } = createFixture({ bootstrap: { node } });
    const { receipt } = await collect([[isVersion, { stdout }]]);
    expect(readJsonFile(receipt as string).tools).toMatchObject({ node: recorded });
  });

  test.each(["v26.5.0-nightly\n", "node v26.5.0\n", "\n"])("refuses the node version output %j", async (stdout) => {
    const { collect } = createFixture();
    expect(await collect([[isVersion, { stdout }]])).toMatchObject({
      code: 2,
      stderr: "Coverage node pin mismatch\n",
    });
  });

  test.each([
    ["node", ".superman/ci/tool.test.ts"],
    ["product", "test/a.test.ts"],
    ["deno", "lib/tests/member.test.ts"],
  ])("refuses a %s inventory without tests", async (name, file) => {
    const { [file]: _test, ...sources } = SOURCES;
    const { root, collect } = createFixture({ sources });
    expect(await collect()).toMatchObject({ code: 1, stderr: `Coverage selects no ${name} tests\n` });
    expect(existsSync(join(root, ".superman-ci"))).toBe(false);
  });

  test("selects as deno tests only the test files below the tests directory of the deno root", async () => {
    const sources = {
      ...SOURCES,
      "lib/tests/data.json": "{}\n",
      "lib/member.test.ts": "export {};\n",
      "other/lib/tests/x.test.ts": "export {};\n",
    };
    const { tools } = await createFixture({ sources }).collect();
    expect(tools.find(isDenoSuite)?.args.slice(3)).toEqual(["lib/tests/member.test.ts"]);
  });

  const failures: [string, number, 1 | 2, (call: Call) => boolean][] = [
    ["Coverage deno process tests failed", 1, 1, isDenoSuite],
    ["Coverage node process tests failed", 1, 1, isNodeSuite],
    ["Coverage product tests failed", 1, 1, isProductSuite],
    ["Coverage deno process tests failed", 3, 2, isDenoSuite],
    ["Coverage node process tests failed", 3, 2, isNodeSuite],
    ["Coverage product tests failed", 3, 2, isProductSuite],
    ["Coverage deno emit failed", 1, 2, isEmit],
    ["Coverage conversion failed", 1, 2, isConversion],
  ];

  test.each(failures)(
    "reports %s with status %i as exit %i without a receipt",
    async (label, status, code, matches) => {
      const { root, collect } = createFixture();
      const result = await collect([[matches, { status, stdout: "child out\n", stderr: "child err\n" }]]);
      expect(result.code).toBe(code);
      expect(result.stdout).toBe("Coverage execution: full request; uncached full\nchild out\n");
      expect(result.stderr).toBe(`child err\n${label} (status=${status}, signal=null, error.code=null)\n`);
      expect(result.receipt).toBeUndefined();
      expect(existsSync(join(reportDirectory(root), "coverage-receipt.json"))).toBe(false);
    },
  );

  test("reports a missing executable as a tool failure", async () => {
    const { collect } = createFixture();
    expect(await collect([[isEmit, { throwNotFound: true }]])).toMatchObject({
      code: 2,
      stderr: "Coverage deno emit failed (status=null, signal=null, error.code=ENOENT)\n",
    });
  });

  test("reports a killed test process as a tool failure", async () => {
    const { collect } = createFixture();
    expect(await collect([], { fate: [isNodeSuite, killed] })).toMatchObject({
      code: 2,
      stderr: "Coverage node process tests failed (status=null, signal=SIGKILL, error.code=null)\n",
    });
  });

  test("stops a test process after exactly 20 minutes and reports a tool failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const events: string[] = [];
      const { collect } = createFixture();
      const { code, stderr } = await collect([], { fate: [isNodeSuite, hanging(events)] });
      expect(events).toEqual(["still running just before the limit", "stopped"]);
      expect({ code, stderr }).toEqual({
        code: 2,
        stderr: "Coverage node process tests failed (status=null, signal=SIGKILL, error.code=ETIMEDOUT)\n",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([0, 1])("refuses a test process that exceeds the output bound and ends with status %i", async (status) => {
    const { collect } = createFixture();
    const result = await collect([[isNodeSuite, { status, stdout: "x".repeat(32 * 1024 * 1024 + 1) }]]);
    expect(result).toMatchObject({
      code: 2,
      stderr: `Coverage node process tests failed (status=${status}, signal=null, error.code=ENOBUFS)\n`,
    });
  });

  test("accepts a child that fills the output bound exactly", async () => {
    const { collect } = createFixture();
    expect(await collect([[isNodeSuite, { stdout: "x".repeat(32 * 1024 * 1024) }]])).toMatchObject({ code: 0 });
  });

  test("removes its working directory after a pass and after a failure", async () => {
    for (const status of [0, 1]) {
      const { root, collect } = createFixture();
      const used: string[] = [];
      const { code } = await collect([
        during(isNodeSuite, (call) => used.push(dirname(call.env?.NODE_V8_COVERAGE ?? "")), { status }),
      ]);
      expect(code).toBe(status);
      const [work = ""] = used;
      expect(basename(work)).toMatch(/^superman-coverage-/u);
      expect(work.startsWith(root)).toBe(false);
      expect(existsSync(work)).toBe(false);
    }
  });

  test("creates the raw profile directories before the suites start", async () => {
    const seen: boolean[] = [];
    const { collect } = createFixture();
    await collect([
      during(isDenoSuite, (call) => seen.push(existsSync(call.env?.DENO_COVERAGE_DIR ?? ""))),
      during(isNodeSuite, (call) => seen.push(existsSync(call.env?.NODE_V8_COVERAGE ?? ""))),
    ]);
    expect(seen).toEqual([true, true]);
  });

  test("adds its report directory beside earlier output", async () => {
    const { root, collect } = createFixture();
    writeTree(root, { ".superman-ci/earlier.json": "{}\n" });
    expect((await collect()).code).toBe(0);
    expect(existsSync(join(root, ".superman-ci/earlier.json"))).toBe(true);
    expect(reportDirectories(root)).toHaveLength(1);
  });

  const mutations: [string, (root: string, commit: () => void) => void][] = [
    ["edits an input", (root) => writeFileSync(join(root, "src/a.ts"), "export const a = 2;\n")],
    ["replaces an input by a link", (root) => replaceByLink(join(root, "src/a.ts"), "b.ts")],
    ["moves the revision", (_root, commit) => commit()],
  ];

  test.each(mutations)("refuses a suite that %s", async (_label, mutate) => {
    const { root, collect } = createFixture();
    let revision = REVISION;
    const commit = () => {
      revision = "b".repeat(40);
    };
    const result = await collect([
      [isGit("rev-parse"), () => ({ stdout: `${revision}\n` })],
      during(isNodeSuite, () => mutate(root, commit)),
    ]);
    expect(result).toMatchObject({ code: 2, stderr: "Coverage inputs changed; caller changes were preserved\n" });
    expect(result.tools.some(isProductSuite)).toBe(false);
  });

  test("fingerprints a tracked link by its target text", async () => {
    const { root, tracked, collect } = createFixture();
    symlinkSync("absent-target", join(root, "docs-link"));
    const files = ["docs-link", ...Object.keys(tracked)];
    const { receipt } = await collect([[isGit("ls-files"), { stdout: `${files.join("\0")}\0` }]]);
    expect(readJsonFile(receipt as string).inputsHash).toBe(expectedInputsHash(root, REVISION, files));
  });

  test("binds the revision and the name, mode and bytes of every input in one digest", async () => {
    const { "lib/member.ts": _member, "lib/tests/member.test.ts": _test, ...sources } = SOURCES;
    const { root, collect } = createFixture({ policy: { deno: undefined }, sources });
    const files = Object.keys(sources).sort();
    for (const file of files) chmodSync(join(root, file), file === "test/a.test.ts" ? 0o755 : 0o644);
    const { receipt } = await collect([
      [isGit("ls-files"), { stdout: `${files.join("\0")}\0` }],
      converts(root, { node: TOTALS, product: TOTALS }),
    ]);
    expect(readJsonFile(receipt as string).inputsHash).toBe(
      "0edea17d1b1918adc380bad8cf8b939794dfc45b1043ef99ff7a89c316153c11",
    );
  });

  const aliases: [string, (directory: string) => void][] = [
    ["a symbolic link", (directory) => symlinkSync(directory, join(directory, "node"))],
    [
      "a nested symbolic link",
      (directory) => {
        mkdirSync(join(directory, "node"));
        symlinkSync("../elsewhere", join(directory, "node/coverage-summary.json"));
      },
    ],
    [
      "a hard link",
      (directory) => linkSync(join(directory, "../../package.json"), join(directory, "coverage-receipt.json")),
    ],
    [
      "a replaced report directory",
      (directory) => {
        renameSync(directory, `${directory}-moved`);
        symlinkSync(`${directory}-moved`, directory);
      },
    ],
  ];

  test.each(aliases)("refuses report output that contains %s", async (_label, alias) => {
    const { root, collect } = createFixture();
    const result = await collect([during(isNodeSuite, () => alias(reportDirectory(root)))]);
    expect(result).toMatchObject({ code: 2, stderr: "Coverage output cannot be an alias\n" });
    expect(result.tools.some(isProductSuite)).toBe(false);
  });

  test("refuses a linked output root before it writes through the link", async () => {
    const { root, collect } = createFixture();
    const target = ownedDirectory("superman-coverage-elsewhere-");
    symlinkSync(target, join(root, ".superman-ci"));
    expect(await collect()).toMatchObject({ code: 2, stderr: "Coverage output cannot be an alias\n" });
    expect(readdirSync(target)).toEqual([]);
  });

  test("reports the refused git command", async () => {
    const { collect } = createFixture();
    const result = await collect([[isGit("ls-files"), { status: 128, stderr: "fatal: not a git repository\n" }]]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("fatal: not a git repository");
  });
});

function replaceByLink(path: string, target: string): void {
  renameSync(path, join(dirname(path), target));
  symlinkSync(target, path);
}
