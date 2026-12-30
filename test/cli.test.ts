import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { configTemplate } from "../src/templates/config.ts";
import { lefthookTemplate } from "../src/templates/lefthook.ts";
import { denoConfigTemplate, hookTemplate, runtimeTemplate } from "../src/templates/runtime.ts";
import { RELEASE_VERSION_LINE } from "../src/version.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 3_060_000, hookTimeout: 3_060_000 });

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const USAGE =
  "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode|copilot] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>] | cache publish --policy <path> --artifacts <dir> --receipt <path>\n";

test("--version prints the reviewed version and exits 0", async () => {
  expect(await run(["--version"])).toEqual({ code: 0, stdout: RELEASE_VERSION_LINE, stderr: "" });
});

test.each<[readonly string[]]>([
  [[]],
  [["--version", "extra"]],
  [["doctor", "extra"]],
  [["no-such-command"]],
  [["--no-such-flag"]],
])("arguments %j print the usage and exit 2", async (args) => {
  expect(await run(args)).toEqual({
    code: 2,
    stdout: "",
    stderr: USAGE,
  });
});

test("pr open rejects invalid argument shapes and --body-file errors with the usage", async () => {
  for (const bad of [
    ["pr", "open"],
    ["pr", "open", ""],
    ["pr", "open", "03", "extra"],
    ["pr", "open", "--unknown"],
    ["pr", "open", "03", "--unknown"],
    ["pr", "open", "03", "--body-file"],
    ["pr", "open", "--body-file"],
    ["pr", "open", "--body-file", "body.md"],
    ["pr", "open", "03", "--body-file", ""],
    ["pr", "open", "03", "--body-file", "--draft"],
    ["pr", "open", "03", "--body-file", "-body.md"],
    ["pr", "open", "03", "--body-file", "a.md", "--body-file", "b.md"],
  ]) {
    expect(await run(bad), bad.join(" ")).toEqual({ code: 2, stdout: "", stderr: USAGE });
  }
});

test("a pr subcommand other than open prints the usage", async () => {
  expect(await run(["pr", "close", "03"])).toEqual({
    code: 2,
    stdout: "",
    stderr: USAGE,
  });
});

test("a non-pr command with open as its second argument prints the usage", async () => {
  expect(await run(["review", "open", "03"])).toEqual({
    code: 2,
    stdout: "",
    stderr: USAGE,
  });
});

const notARepoHost: ExecHost = {
  Command: class {
    spawn() {
      return {
        pid: 1,
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("fatal: not a git repository\n"));
            controller.close();
          },
        }),
        status: Promise.resolve({ code: 128, signal: null }),
        kill() {},
      };
    }
  } as unknown as ExecHost["Command"],
  kill() {},
  cwd: () => "/nonexistent",
};

test("gate pre-commit dispatches to the gate, not the usage fallthrough", async () => {
  expect(await run(["gate", "pre-commit"], { cwd: "/nonexistent", host: notARepoHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "gate pre-commit: not a Git repository\n",
  });
});

test("hook pre-commit dispatches to the hook, not the usage fallthrough", async () => {
  expect(await run(["hook", "pre-commit"], { cwd: "/nonexistent", host: notARepoHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "hook pre-commit: not a Git repository\n",
  });
});

test.each<[readonly string[]]>([
  [["gate"]],
  [["gate", "other"]],
  [["gate", "pre-commit", "extra"]],
  [["other", "pre-commit"]],
  [["other", "slow-plan"]],
  [["hook"]],
  [["hook", "other"]],
])("arguments %j fall through to the usage", async (args) => {
  expect(await run(args, { cwd: "/nonexistent", host: notARepoHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: USAGE,
  });
});

const throwingHost: ExecHost = {
  Command: class {
    constructor() {
      throw new Error("boom");
    }
  } as unknown as ExecHost["Command"],
  kill() {},
  cwd: () => "/nonexistent",
};

test("cli returns exit 2 on unexpected throws in init, gate pre-commit, and hook pre-commit", async () => {
  expect(
    await run(["init", "--ci-profile", "p.json", "--approver", "octo", "--app-slug", "acme-agent"], {
      cwd: "/nonexistent",
      host: throwingHost,
      env: { SUPERMAN_APP_ID: "42" },
    }),
  ).toEqual({ code: 2, stdout: "", stderr: "init: tool failure\n" });

  expect(await run(["gate", "pre-commit"], { cwd: "/nonexistent", host: throwingHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "gate pre-commit: tool failure\n",
  });

  expect(await run(["hook", "pre-commit"], { cwd: "/nonexistent", host: throwingHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "hook pre-commit: tool failure\n",
  });
});

test("cli returns exit 2 instead of the usage when the host throws in pr open, claim, next, skills, and audit", async () => {
  for (const [args, label] of [
    [["pr", "open", "03"], "pr open"],
    [["pr", "open", "03", "--draft"], "pr open"],
    [["pr", "open", "03", "--body-file", "body.md"], "pr open"],
    [["pr", "open", "--draft", "--body-file", "body.md", "03"], "pr open"],
    [["claim", "03"], "claim"],
    [["next"], "next"],
    [["skills", "sync"], "skills sync"],
    [["skills", "lock", "--pocock", "a".repeat(40)], "skills lock"],
    [["skills", "verify"], "skills verify"],
    [["audit"], "audit"],
  ] as const) {
    const res = await run(args, { cwd: "/nonexistent", host: throwingHost });
    expect(res.code, label).toBe(2);
    expect(res.stderr, label).not.toBe(USAGE);
  }
});

function coverageCheckout(policy: Record<string, unknown>): string {
  const cwd = mkdtempSync(join(tmpdir(), "superman-cli-coverage-"));
  directories.push(cwd);
  mkdirSync(join(cwd, ".superman", "ci"), { recursive: true });
  writeFileSync(join(cwd, ".superman", "ci", "coverage.json"), JSON.stringify(policy));
  const bootstrap = { tools: { node: "26" }, test: { files: [] } };
  writeFileSync(join(cwd, ".superman", "ci", "bootstrap.json"), JSON.stringify(bootstrap));
  return cwd;
}

test.each<[readonly string[], string]>([
  [["gate", "coverage"], "full request; uncached full"],
  [["gate", "coverage", "--mode", "full"], "full request; uncached full"],
  [
    ["gate", "coverage", "--mode", "incremental"],
    "incremental request; uncached full (incremental coverage reuse is not activated; no trusted complete coverage ledger)",
  ],
  [["gate", "coverage", "--mode", "nightly"], "nightly request; uncached full"],
])("arguments %j start the coverage collection in the requested mode", async (args, announced) => {
  expect(await run(args, { cwd: coverageCheckout({}), host: throwingHost })).toEqual({
    code: 2,
    stdout: `Coverage execution: ${announced}\n`,
    stderr: "coverage policy: must declare inventories or top-level node/product/deno scopes\n",
  });
});

test.each<[readonly string[]]>([
  [["other", "coverage"]],
  [["gate", "coverage", "full"]],
  [["gate", "coverage", "--mode"]],
  [["gate", "coverage", "--mode", "other"]],
  [["gate", "coverage", "--mode", "full", "extra"]],
  [["gate", "coverage", "--only", "full"]],
])("arguments %j print the usage and start no coverage collection", async (args) => {
  expect(await run(args, { cwd: "/nonexistent", host: throwingHost })).toEqual({ code: 2, stdout: "", stderr: USAGE });
});

test("gate coverage reports a tool failure when its checkout does not exist", async () => {
  expect(await run(["gate", "coverage"], { cwd: "/nonexistent", host: throwingHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "gate coverage: tool failure\n",
  });
});

test("gate coverage runs its tools through the injected host and env", async () => {
  const exclude = [
    "**/*.d.ts",
    "**/*.test.ts",
    "test/**",
    ".superman/ci/raw-fixture.ts",
    "vitest.config.ts",
    "vitest.config.stryker.ts",
  ];
  const { host, calls } = responderHost([[({ program }) => program === "node", { stdout: "v25.0.0\n" }]]);
  const minimum = { lines: 90, statements: 90, branches: 90, functions: 90 };
  const cwd = coverageCheckout({ version: 1, target: 100, minimum, product: ["src/**/*.ts"], exclude });
  const result = await run(["gate", "coverage"], {
    cwd,
    host,
    env: { SUPERMAN_NODE_BIN: "/injected/node", INJECTED_MARKER: "yes" },
  });
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("Coverage node pin mismatch\n");
  expect(calls.map((call) => [call.program, ...call.args])).toEqual([["node", "--version"]]);
  expect(calls[0]?.env?.SUPERMAN_NODE_BIN).toBe("/injected/node");
  expect(calls[0]?.env?.INJECTED_MARKER).toBeUndefined();
});

function cliEnvFixture() {
  const cwd = mkdtempSync(join(tmpdir(), "superman-cli-env-"));
  directories.push(cwd);
  const receiptDir = join(cwd, ".git", "superman", "receipts");
  mkdirSync(join(cwd, ".superman", "hooks"), { recursive: true });
  const config = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates (linux)", app: "github-actions" }],
    }),
  ) as { gates: Record<string, unknown> };
  config.gates.comments = { enabled: false };
  writeFileSync(join(cwd, "superman.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(join(cwd, "lefthook.yml"), lefthookTemplate());
  writeFileSync(join(cwd, ".superman", "runtime.json"), runtimeTemplate());
  writeFileSync(join(cwd, ".superman", "deno.json"), denoConfigTemplate());
  writeFileSync(join(cwd, ".superman", "hooks", "pre-commit"), hookTemplate());

  const fixedMs = Date.parse("2026-12-03T12:34:56.000Z");
  const { host, calls } = responderHost(
    [
      [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
      [({ program, args }) => program === "git" && args[0] === "diff", { stdout: "A\0docs/note.md\0" }],
      [({ program, args }) => program === "git" && args[0] === "symbolic-ref", { stdout: "main\n" }],
      [({ program, args }) => program === "git" && args[1] === "HEAD", { stdout: `${"a".repeat(40)}\n` }],
      [
        ({ program, args }) => program === "git" && args.includes("superman/receipts"),
        { stdout: ".git/superman/receipts\n" },
      ],
      [({ program }) => program === "archgate" || program === "pnpm" || program === "knip", {}],
    ],
    cwd,
  );
  return { cwd, receiptDir, fixedMs, host, calls };
}

test("cli forwards injected env SUPERMAN_APP_ID to init instead of reading process.env", async () => {
  const { cwd } = cliEnvFixture();
  const initResult = await run(
    ["init", "--ci-profile", "missing.json", "--approver", "octo", "--app-slug", "acme-agent"],
    {
      cwd,
      host: notARepoHost,
      env: { SUPERMAN_APP_ID: "42" },
    },
  );
  expect(initResult.stderr).toBe("init: not a Git repository\n");
});

test("cli forwards injected env and now to gate pre-commit", async () => {
  const { cwd, receiptDir, fixedMs, host, calls } = cliEnvFixture();
  const gateResult = await run(["gate", "pre-commit"], {
    cwd,
    host,
    env: { PATH: "/custom/bin", INJECTED_MARKER: "yes" },
    now: () => fixedMs,
  });
  expect(gateResult.code, gateResult.stderr).toBe(0);
  expect(calls.some((call) => call.program === "git" && call.env?.INJECTED_MARKER === "yes")).toBe(true);
  const gateReceiptName = readdirSync(receiptDir).find((name) => name.startsWith("gate.pre-commit-"));
  const gateReceipt = JSON.parse(readFileSync(join(receiptDir, gateReceiptName ?? ""), "utf8")) as {
    startedAt: string;
  };
  expect(gateReceipt.startedAt).toBe("2026-12-03T12:34:56.000Z");
});

test("cli forwards injected env and now to hook pre-commit", async () => {
  const { cwd, receiptDir, fixedMs, host } = cliEnvFixture();
  const hookResult = await run(["hook", "pre-commit"], {
    cwd,
    host,
    env: { LEFTHOOK: "0" },
    now: () => fixedMs,
  });
  expect(hookResult.code).toBe(2);
  expect(hookResult.stderr).toContain("LEFTHOOK is a bypass override");
  const hookReceiptName = readdirSync(receiptDir).find((name) => name.startsWith("hook.pre-commit-"));
  const hookReceipt = JSON.parse(readFileSync(join(receiptDir, hookReceiptName ?? ""), "utf8")) as {
    startedAt: string;
  };
  expect(hookReceipt.startedAt).toBe("2026-12-03T12:34:56.000Z");
});

test("invalid claim, next, and skills argument shapes print the usage and exit 2", async () => {
  expect(await run(["next", "extra"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["not-skills", "sync"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["claim"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["claim", "--unknown"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["claim", "08", "09"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["skills"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["skills", "sync", "--unknown"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["skills", "sync", "--unknown", "claude"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["skills", "sync", "--copy", "--copy"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["skills", "sync", "--harness"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["skills", "sync", "--harness", "unknown"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["skills", "sync", "--harness", "claude", "--harness", "codex"])).toEqual({
    code: 2,
    stdout: "",
    stderr: USAGE,
  });
  expect(await run(["skills", "lock"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["skills", "lock", "--wrong", "a".repeat(40)])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["skills", "lock", "--pocock", "a".repeat(40), "extra"])).toEqual({
    code: 2,
    stdout: "",
    stderr: USAGE,
  });
  expect(await run(["skills", "lock", "--pocock", ""])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  expect(await run(["skills", "verify", "--unknown"])).toEqual({ code: 2, stdout: "", stderr: USAGE });
});

test("gate pre-pr and gate ci parse flags, guard throws, and forward options through runStageGate", async () => {
  expect(await run(["gate", "pre-pr", "--gate", "G4"], { cwd: "/nonexistent", host: notARepoHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "gate pre-pr: not a Git repository\n",
  });
  expect(
    await run(["gate", "ci", "--base", "origin/main", "--gate", "G8", "--receipt", ".superman-ci/g8.json"], {
      cwd: "/nonexistent",
      host: notARepoHost,
    }),
  ).toEqual({
    code: 2,
    stdout: "",
    stderr: "gate ci: not a Git repository\n",
  });
  expect(await run(["gate", "pre-pr"], { cwd: "/nonexistent", host: throwingHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "gate pre-pr: tool failure\n",
  });
  expect(await run(["gate", "ci"], { cwd: "/nonexistent", host: throwingHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "gate ci: tool failure\n",
  });
  for (const bad of [
    ["other", "pre-pr"],
    ["other", "ci"],
    ["gate", "pre-pr", "--unknown"],
    ["gate", "pre-pr", "--gate"],
    ["gate", "pre-pr", "--base"],
    ["gate", "pre-pr", "--receipt"],
    ["gate", "ci", "--gate", ""],
    ["gate", "ci", "extra"],
    ["gate", "pre-pr", "--gate", "G4", "--gate", "G8"],
    ["gate", "pre-pr", "--base", "a", "--base", "b"],
    ["gate", "pre-pr", "--receipt", "a", "--receipt", "b"],
    ["gate", "pre-commit", "--record-comments"],
    ["gate", "pre-pr", "--record-comments"],
    ["gate", "ci", "--record-comments"],
    ["gate", "nightly", "--record-comments"],
  ]) {
    expect(await run(bad, { cwd: "/nonexistent", host: notARepoHost })).toEqual({
      code: 2,
      stdout: "",
      stderr: USAGE,
    });
  }

  const cwd = mkdtempSync(join(tmpdir(), "superman-cli-stage-"));
  directories.push(cwd);
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(
    join(cwd, "superman.config.json"),
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  );
  const sha = "a".repeat(40);
  const fixedMs = Date.parse("2026-12-06T12:34:56.000Z");
  const { host, calls } = responderHost(
    [
      [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
      [
        ({ program, args }) => program === "git" && args.includes("--absolute-git-dir"),
        { stdout: `${join(cwd, ".git")}\n.git\n${cwd}\n` },
      ],
      [({ program, args }) => program === "git" && args.includes("custom/base^{commit}"), { stdout: `${sha}\n` }],
      [({ program, args }) => program === "git" && args.includes("HEAD^{commit}"), { stdout: `${sha}\n` }],
      [({ program, args }) => program === "git" && args[0] === "symbolic-ref", { stdout: "ticket/demo-01\n" }],
      [({ program, args }) => program === "git" && args.includes("ls-files"), { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "ls-tree", { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
      [
        ({ program, args }) => program === "git" && args.includes("superman/receipts"),
        { stdout: ".git/superman/receipts\n" },
      ],
    ],
    cwd,
  );

  const prePr = await run(
    ["gate", "pre-pr", "--base", "custom/base", "--gate", "G6", "--receipt", ".superman-ci/cli-out.json"],
    {
      cwd,
      host,
      env: { CLI_MARKER: "stage-test" },
      now: () => fixedMs,
    },
  );
  expect(prePr.code).toBe(1);
  expect(prePr.stderr).toContain("G6");
  expect(
    calls.some((call) => call.args.includes("custom/base^{commit}") && call.env?.CLI_MARKER === "stage-test"),
  ).toBe(true);
  const receipt = JSON.parse(readFileSync(join(cwd, ".superman-ci", "cli-out.json"), "utf8")) as {
    kind: string;
    startedAt: string;
    results: Array<{ gate: string }>;
  };
  expect(receipt.kind).toBe("gate.pre-pr");
  expect(receipt.startedAt).toBe("2026-12-06T12:34:56.000Z");
  expect(receipt.results[0]?.gate).toBe("G6");

  const ciNoFlags = await run(["gate", "ci"], { cwd, host, env: { CLI_MARKER: "ci-test" }, now: () => fixedMs });
  expect(ciNoFlags.code).toBe(2);
  expect(ciNoFlags.stderr).toContain("gate ci: cannot resolve base origin/main");
});

test("cli dispatches valid stage-scoped gate flags to runStageGate without returning usage", async () => {
  const sha40 = "a".repeat(40);
  const sha64 = "b".repeat(64);
  for (const args of [
    ["gate", "pre-pr", "--mutation-lane", "fast"],
    ["gate", "pre-pr", "--incremental"],
    ["gate", "pre-pr", "--affected"],
    ["gate", "ci", "--mutation-lane", "slow"],
    ["gate", "ci", "--affected"],
    ["gate", "nightly"],
    ["gate", "nightly", "--broad-audit"],
    ["gate", "nightly", "--broad-audit", "--release-revision", sha40],
    ["gate", "nightly", "--release-revision", sha64, "--receipt", ".superman-ci/nightly.json"],
  ]) {
    const res = await run(args, { cwd: "/nonexistent", host: notARepoHost });
    expect(res.code, args.join(" ")).toBe(2);
    expect(res.stderr, args.join(" ")).toBe(`gate ${args[1]}: not a Git repository\n`);
  }
});

test("cli refuses --affected on gate nightly with a dedicated error", async () => {
  expect(await run(["gate", "nightly", "--affected"], { cwd: "/nonexistent", host: notARepoHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "gate nightly: --affected is forbidden on nightly; nightly always runs uncached full checks\n",
  });
});

test("cli prints the usage for gate flags of another stage, duplicate or unknown flags, and malformed or flag-like values", async () => {
  const sha40 = "a".repeat(40);
  const sha64 = "b".repeat(64);
  for (const bad of [
    ["gate", "pre-pr", "--affected", "--affected"],
    ["gate", "pre-pr", "--incremental", "--incremental"],
    ["gate", "ci", "--affected", "--affected"],
    ["gate", "pre-pr", "--broad-audit"],
    ["gate", "ci", "--broad-audit"],
    ["gate", "pre-pr", "--release-revision", sha40],
    ["gate", "ci", "--release-revision", sha40],
    ["gate", "nightly", "--mutation-lane", "fast"],
    ["gate", "nightly", "--mutation-lane", "slow"],
    ["gate", "nightly", "--broad-audit", "--broad-audit"],
    ["gate", "nightly", "--release-revision", "not-a-sha"],
    ["gate", "nightly", "--release-revision", `x${sha40}`],
    ["gate", "nightly", "--release-revision", `${sha40}x`],
    ["gate", "nightly", "--release-revision", `x${sha64}`],
    ["gate", "nightly", "--release-revision", `${sha64}x`],
    ["gate", "nightly", "--bogus", sha40],
    ["gate", "nightly", "--release-revision", sha40, "--release-revision", sha64],
    ["gate", "pre-pr", "--bogus", "fast"],
    ["gate", "ci", "--bogus", "slow"],
    ["gate", "pre-pr", "--mutation-lane", "medium"],
    ["gate", "pre-pr", "--mutation-lane", "fast", "--mutation-lane", "slow"],
    ["gate", "pre-pr", "--base", "--gate"],
    ["gate", "ci", "--gate", "--receipt"],
    ["gate", "ci", "--receipt", "-out.json"],
    ["gate", "pre-pr", "--mutation-lane", "-fast"],
    ["gate", "nightly", "--release-revision", `-${sha40}`],
  ]) {
    expect(await run(bad, { cwd: "/nonexistent", host: notARepoHost }), bad.join(" ")).toEqual({
      code: 2,
      stdout: "",
      stderr: USAGE,
    });
  }
});

test("gate nightly forwards --broad-audit=true into runStageGate so first-audit initializes without activatedAt", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "superman-cli-nightly-"));
  directories.push(cwd);
  mkdirSync(join(cwd, ".git"), { recursive: true });
  mkdirSync(join(cwd, ".superman", "ci"), { recursive: true });
  writeFileSync(
    join(cwd, ".superman", "ci", "tool-assets.json"),
    JSON.stringify({
      deno: {
        version: "2.9.8",
        status: "accepted",
        approval: "gate1#1",
        "linux-x64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno.zip",
          sha256: "a".repeat(64),
        },
      },
    }),
  );
  writeFileSync(
    join(cwd, "superman.config.json"),
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  );
  const sha = "a".repeat(40);
  const fixedMs = Date.parse("2026-12-06T12:34:56.000Z");
  const { host } = responderHost(
    [
      [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
      [
        ({ program, args }) => program === "git" && args.includes("--absolute-git-dir"),
        { stdout: `${join(cwd, ".git")}\n.git\n${cwd}\n` },
      ],
      [({ program, args }) => program === "git" && args.includes("HEAD^1^{commit}"), { stdout: `${sha}\n` }],
      [({ program, args }) => program === "git" && args.includes("HEAD^{commit}"), { stdout: `${sha}\n` }],
      [({ program, args }) => program === "git" && args[0] === "symbolic-ref", { stdout: "main\n" }],
      [({ program, args }) => program === "git" && args.includes("ls-files"), { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "ls-tree", { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "diff", { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "show", { status: 128, stderr: "not found" }],
      [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
    ],
    cwd,
  );

  const res = await run(
    ["gate", "nightly", "--broad-audit", "--gate", "G6", "--receipt", ".superman-ci/nightly.json"],
    {
      cwd,
      host,
      env: {},
      now: () => fixedMs,
    },
  );
  expect(res.code).toBe(1);
  expect(res.stderr).not.toContain("missing activatedAt");
  const receipt = JSON.parse(readFileSync(join(cwd, ".superman-ci", "nightly.json"), "utf8")) as {
    kind: string;
    broadAudit?: { applicability?: { mode?: string; required?: boolean; initialization?: boolean } };
  };
  expect(receipt.kind).toBe("gate.nightly");
  expect(receipt.broadAudit?.applicability).toMatchObject({
    mode: "first-audit",
    required: true,
    initialization: true,
  });
});

function ticketBranchRepoFixture() {
  const cwd = mkdtempSync(join(tmpdir(), "superman-cli-hbm-"));
  directories.push(cwd);
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(
    join(cwd, "superman.config.json"),
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  );
  const sha = "a".repeat(40);
  const { host } = responderHost(
    [
      [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
      [
        ({ program, args }) => program === "git" && args.includes("--absolute-git-dir"),
        { stdout: `${join(cwd, ".git")}\n.git\n${cwd}\n` },
      ],
      [({ program, args }) => program === "git" && args[0] === "rev-parse", { stdout: `${sha}\n` }],
      [({ program, args }) => program === "git" && args[0] === "symbolic-ref", { stdout: "ticket/demo-01\n" }],
      [({ program, args }) => program === "git" && args.includes("ls-files"), { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "ls-tree", { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "diff", { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "show", { status: 128, stderr: "missing" }],
      [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
    ],
    cwd,
  );
  const fixedMs = Date.parse("2026-12-07T12:00:00.000Z");
  return { cwd, host, fixedMs };
}

test("gateRunner requires CI H/B/M event inputs on ci without event and on pre-pr under GITHUB_ACTIONS or GITHUB_EVENT_PATH", async () => {
  const { cwd, host, fixedMs } = ticketBranchRepoFixture();
  for (const [args, env] of [
    [["gate", "ci", "--gate", "G4"], {}],
    [["gate", "pre-pr", "--gate", "G4"], { GITHUB_ACTIONS: "true" }],
    [["gate", "pre-pr", "--gate", "G4"], { GITHUB_EVENT_PATH: "/nonexistent/event.json" }],
  ] as const) {
    const res = await run([...args], { cwd, host, env, now: () => fixedMs });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("missing CI pull-request identity evidence");
  }
});

test("gateRunner pre-pr does not throw when options.env is omitted", async () => {
  const { cwd, host, fixedMs } = ticketBranchRepoFixture();
  const omittedEnvRes = await run(["gate", "pre-pr", "--gate", "G10"], { cwd, host, now: () => fixedMs });
  expect(omittedEnvRes.code).toBe(1);
});

describe("gate --mutation-engine CLI flag", () => {
  test("CLI rejects --mutation-engine on nightly stage with exit 2", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-cli-me-"));
    directories.push(cwd);
    const nightly = await run(["gate", "nightly", "--mutation-engine", "muex"], { cwd });
    expect(nightly.code).toBe(2);
    expect(nightly.stderr).toContain("usage:");
  });

  test("CLI rejects duplicate --mutation-engine flag on ci stage with exit 2", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-cli-me-"));
    directories.push(cwd);
    const dup = await run(["gate", "ci", "--mutation-engine", "muex", "--mutation-engine", "other"], { cwd });
    expect(dup.code).toBe(2);
    expect(dup.stderr).toContain("usage:");
  });

  test("CLI accepts --mutation-engine on pre-pr stage without usage refusal", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-cli-me-"));
    directories.push(cwd);
    const res = await run(["gate", "pre-pr", "--gate", "G4", "--base", "HEAD", "--mutation-engine", "muex"], { cwd });
    expect(res.stderr).not.toContain("usage:");
  });
});

describe("gate --mutation-shard CLI flag", () => {
  test("accepts valid --mutation-shard i/K only on gate nightly and refuses pre-commit, pre-pr, ci, and invalid specs", async () => {
    for (const valid of [
      ["gate", "nightly", "--mutation-shard", "0/1"],
      ["gate", "nightly", "--mutation-shard", "0/6"],
      ["gate", "nightly", "--mutation-shard", "5/6"],
      ["gate", "nightly", "--gate", "G6", "--mutation-shard", "2/6"],
    ]) {
      const res = await run(valid, { cwd: "/nonexistent", host: notARepoHost });
      expect(res.code, valid.join(" ")).toBe(2);
      expect(res.stderr, valid.join(" ")).toBe("gate nightly: not a Git repository\n");
    }

    const sha40 = "a".repeat(40);
    for (const bad of [
      ["gate", "pre-commit", "--mutation-shard", "0/6"],
      ["gate", "pre-pr", "--mutation-shard", "0/6"],
      ["gate", "ci", "--mutation-shard", "0/6"],
      ["gate", "nightly", "--mutation-shard"],
      ["gate", "nightly", "--mutation-shard", ""],
      ["gate", "nightly", "--mutation-shard", "0/0"],
      ["gate", "nightly", "--mutation-shard", "-1/6"],
      ["gate", "nightly", "--mutation-shard", "0/-6"],
      ["gate", "nightly", "--mutation-shard", "6/6"],
      ["gate", "nightly", "--mutation-shard", "7/6"],
      ["gate", "nightly", "--mutation-shard", "01/6"],
      ["gate", "nightly", "--mutation-shard", "0/06"],
      ["gate", "nightly", "--mutation-shard", "0/6a"],
      ["gate", "nightly", "--mutation-shard", "a/6"],
      ["gate", "nightly", "--mutation-shard", "0/b"],
      ["gate", "nightly", "--mutation-shard", "0/"],
      ["gate", "nightly", "--mutation-shard", "/6"],
      ["gate", "nightly", "--mutation-shard", "0/6/1"],
      ["gate", "nightly", "--mutation-shard", "1.5/6"],
      ["gate", "nightly", "--mutation-shard", "0/6", "--mutation-shard", "1/6"],
      ["gate", "nightly", "--mutation-shard", "0/6", "--broad-audit"],
      ["gate", "nightly", "--broad-audit", "--mutation-shard", "0/6"],
      ["gate", "nightly", "--mutation-shard", "0/6", "--release-revision", sha40],
      ["gate", "nightly", "--release-revision", sha40, "--mutation-shard", "0/6"],
    ]) {
      expect(await run(bad, { cwd: "/nonexistent", host: notARepoHost }), bad.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr: USAGE,
      });
    }
  });

  test("forwards --mutation-shard 0/2 through runStageGate and emits a partial nightly shard receipt", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-cli-shard-"));
    directories.push(cwd);
    mkdirSync(join(cwd, ".git"), { recursive: true });
    mkdirSync(join(cwd, ".superman", "ci"), { recursive: true });
    mkdirSync(join(cwd, "src"), { recursive: true });
    const srcA = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    const srcB = "export function mul(a: number, b: number): number {\n  return a * b + a * b;\n}\n";
    writeFileSync(join(cwd, "src", "a.ts"), srcA);
    writeFileSync(join(cwd, "src", "b.ts"), srcB);
    writeFileSync(
      join(cwd, "stryker.config.json"),
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    writeFileSync(
      join(cwd, ".superman", "ci", "tool-assets.json"),
      JSON.stringify({
        deno: {
          version: "2.9.9",
          status: "accepted",
          approval: "gate1#1",
          "linux-x64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
            sha256: "a".repeat(64),
          },
        },
      }),
    );
    writeFileSync(
      join(cwd, ".superman", "ci", "bootstrap.json"),
      JSON.stringify({
        version: 1,
        tools: { stryker: "10.1.1", typescript: "5.9.3" },
        policyInputs: ["stryker.config.json"],
        quality: { mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] } },
      }),
    );
    writeFileSync(
      join(cwd, "superman.config.json"),
      configTemplate({
        appId: 42,
        appSlug: "acme-agent",
        approver: "octo",
        repo: "acme/widgets",
        requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
      }),
    );
    const sha = "a".repeat(40);
    const fixedMs = Date.parse("2026-12-20T12:00:00.000Z");
    const lsTreeLong = [
      `100644 blob ${sha} ${String(Buffer.byteLength(srcA)).padStart(7, " ")}\tsrc/a.ts`,
      `100644 blob ${sha} ${String(Buffer.byteLength(srcB)).padStart(7, " ")}\tsrc/b.ts`,
      "",
    ].join("\0");
    const { host } = responderHost(
      [
        [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
        [
          ({ program, args }) => program === "git" && args.includes("--absolute-git-dir"),
          { stdout: `${join(cwd, ".git")}\n.git\n${cwd}\n` },
        ],
        [({ program, args }) => program === "git" && args.includes("HEAD^1^{commit}"), { stdout: `${sha}\n` }],
        [({ program, args }) => program === "git" && args.includes("HEAD^{commit}"), { stdout: `${sha}\n` }],
        [({ program, args }) => program === "git" && args[0] === "symbolic-ref", { stdout: "main\n" }],
        [({ program, args }) => program === "git" && args.includes("ls-files"), { stdout: "" }],
        [
          ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("-l"),
          { stdout: lsTreeLong },
        ],
        [
          ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("--name-only"),
          { stdout: "src/a.ts\0src/b.ts\0stryker.config.json\0" },
        ],
        [({ program, args }) => program === "git" && args[0] === "diff", { stdout: "" }],
        [({ program, args }) => program === "git" && args[0] === "show", { status: 128, stderr: "not found" }],
        [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (call) => {
            const mutateIdx = call.args.indexOf("--mutate");
            const selectors = mutateIdx >= 0 ? call.args[mutateIdx + 1].split(",") : [];
            const filesMap: Record<string, unknown> = {};
            for (const file of selectors) {
              filesMap[file] = {
                language: "typescript",
                source: readFileSync(join(cwd, file), "utf8"),
                mutants: [
                  {
                    id: `m-${file}`,
                    mutatorName: "ArithmeticOperator",
                    replacement: "a - b",
                    location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                    status: "Killed",
                    killedBy: ["t1"],
                    testsCompleted: 1,
                  },
                ],
              };
            }
            mkdirSync(join(cwd, ".superman-ci"), { recursive: true });
            writeFileSync(
              join(cwd, ".superman-ci", "mutation.json"),
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
                projectRoot: realpathSync(cwd),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: selectors,
                  mutator: { excludedMutations: ["StringLiteral"] },
                },
                testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "works" }] } },
                files: filesMap,
              }),
            );
            return { status: 0, stdout: "", stderr: "" };
          },
        ],
      ],
      cwd,
    );

    const res = await run(
      ["gate", "nightly", "--gate", "G6", "--mutation-shard", "0/2", "--receipt", ".superman-ci/shard-0.json"],
      { cwd, host, env: { SUPERMAN_LEG: "linux-x64" }, now: () => fixedMs },
    );
    expect(res.code, res.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(join(cwd, ".superman-ci", "shard-0.json"), "utf8")) as {
      kind: string;
      satisfiesFullBar?: boolean;
      quality?: { shard?: { shardIndex?: number; shardCount?: number; ownedFiles?: string[]; notMeasured?: string[] } };
      results: Array<{ gate: string; status: string; notMeasured?: string[] }>;
    };
    expect(receipt.kind).toBe("gate.nightly");
    expect(receipt.satisfiesFullBar).toBe(false);
    expect(receipt.quality?.shard).toMatchObject({
      shardIndex: 0,
      shardCount: 2,
      ownedFiles: ["src/b.ts"],
      notMeasured: ["src/a.ts"],
    });
    expect(receipt.results[0]).toMatchObject({ gate: "G6", status: "pass", notMeasured: ["src/a.ts"] });
  });
});

describe("gate slow-plan and --mutation-shard flags CLI parsing", () => {
  test("dispatches gate slow-plan with optional --base and rejects malformed slow-plan arguments with exit 2", async () => {
    for (const args of [
      ["gate", "slow-plan"],
      ["gate", "slow-plan", "--base", "origin/main"],
    ]) {
      const res = await run(args, { cwd: "/nonexistent", host: notARepoHost });
      expect(res, args.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr: "gate slow-plan: not a Git repository\n",
      });
    }
    for (const bad of [
      ["gate", "slow-plan", "--base"],
      ["gate", "slow-plan", "--base", ""],
      ["gate", "slow-plan", "--base", "-x"],
      ["gate", "slow-plan", "--base", "a", "--base", "b"],
      ["gate", "slow-plan", "extra"],
      ["gate", "slow-plan", "--other"],
      ["gate", "slow-plan", "--other", "x"],
    ]) {
      expect(await run(bad, { cwd: "/nonexistent", host: notARepoHost }), bad.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr: USAGE,
      });
    }
  });

  test("accepts --shard-leg and --shard-weights only with gate ci --gate G6 --mutation-lane slow --mutation-shard", async () => {
    const valid = [
      "gate",
      "ci",
      "--gate",
      "G6",
      "--mutation-lane",
      "slow",
      "--mutation-shard",
      "0/2",
      "--shard-leg",
      "linux-x64",
      "--shard-weights",
      "1,2",
    ];
    const res = await run(valid, { cwd: "/nonexistent", host: notARepoHost });
    expect(res).toEqual({ code: 2, stdout: "", stderr: "gate ci: not a Git repository\n" });

    const refused: Array<{ args: string[]; match: string | RegExp }> = [
      {
        args: ["gate", "ci", "--gate", "G4", "--mutation-lane", "slow", "--mutation-shard", "0/2"],
        match: "--gate G6",
      },
      {
        args: ["gate", "ci", "--gate", "G6", "--mutation-lane", "fast", "--mutation-shard", "0/2"],
        match: "--mutation-lane slow",
      },
      {
        args: ["gate", "ci", "--gate", "G6", "--mutation-lane", "slow", "--mutation-shard", "0/2", "--affected"],
        match: "--affected",
      },
      {
        args: ["gate", "ci", "--gate", "G6", "--mutation-lane", "slow", "--mutation-shard", "0/2", "--incremental"],
        match: "--incremental",
      },
      {
        args: ["gate", "ci", "--gate", "G6", "--mutation-lane", "slow", "--mutation-shard", "0/2", "--shard-leg"],
        match: "usage:",
      },
      {
        args: [
          "gate",
          "ci",
          "--gate",
          "G6",
          "--mutation-lane",
          "slow",
          "--mutation-shard",
          "0/2",
          "--shard-leg",
          "macos-arm64",
        ],
        match: "--shard-leg",
      },
      {
        args: [
          "gate",
          "ci",
          "--gate",
          "G6",
          "--mutation-lane",
          "slow",
          "--mutation-shard",
          "0/2",
          "--shard-leg",
          "linux-x64,",
        ],
        match: "--shard-leg",
      },
      {
        args: [
          "gate",
          "ci",
          "--gate",
          "G6",
          "--mutation-lane",
          "slow",
          "--mutation-shard",
          "0/2",
          "--shard-weights",
          "1,,2",
        ],
        match: "--shard-weights",
      },
      {
        args: [
          "gate",
          "ci",
          "--gate",
          "G6",
          "--mutation-lane",
          "slow",
          "--mutation-shard",
          "0/2",
          "--shard-weights",
          "1,0",
        ],
        match: "--shard-weights",
      },
      {
        args: [
          "gate",
          "ci",
          "--gate",
          "G6",
          "--mutation-lane",
          "slow",
          "--mutation-shard",
          "0/2",
          "--shard-leg",
          "darwin-arm64,linux-x64,linux-arm64",
        ],
        match: "--shard-leg",
      },
      {
        args: [
          "gate",
          "ci",
          "--gate",
          "G6",
          "--mutation-lane",
          "slow",
          "--mutation-shard",
          "0/2",
          "--shard-weights",
          "1",
        ],
        match: "--shard-weights",
      },
      {
        args: ["gate", "ci", "--gate", "G6", "--mutation-lane", "slow", "--shard-leg", "linux-x64"],
        match: "--shard-leg",
      },
      {
        args: ["gate", "ci", "--gate", "G6", "--mutation-lane", "slow", "--shard-weights", "1,2"],
        match: "--shard-weights",
      },
      {
        args: [
          "gate",
          "ci",
          "--gate",
          "G6",
          "--mutation-lane",
          "slow",
          "--mutation-shard",
          "0/2",
          "--mutation-engine",
          "muex",
        ],
        match: "Stryker",
      },
      {
        args: ["gate", "pre-pr", "--shard-leg", "linux-x64"],
        match: "--shard-leg",
      },
      {
        args: ["gate", "pre-commit", "--shard-leg", "linux-x64"],
        match: "usage:",
      },
      {
        args: ["gate", "nightly", "--mutation-shard", "0/6", "--shard-leg", "linux-x64"],
        match: "--shard-leg",
      },
      {
        args: ["gate", "nightly", "--mutation-shard", "0/6", "--shard-weights", "1,1,1,1,1,1"],
        match: "--shard-weights",
      },
      {
        args: [
          "gate",
          "nightly-merge",
          "--shards",
          "shards",
          "--expected-shards",
          "2",
          "--receipt",
          ".superman-ci/out.json",
          "--shard-leg",
          "linux-x64",
        ],
        match: "usage:",
      },
      {
        args: [
          "gate",
          "nightly-merge",
          "--shards",
          "shards",
          "--expected-shards",
          "2",
          "--receipt",
          ".superman-ci/out.json",
          "--shard-weights",
          "1,2",
        ],
        match: "usage:",
      },
    ];
    for (const { args, match } of refused) {
      const res = await run(args, { cwd: "/nonexistent", host: notARepoHost });
      expect(res.code, args.join(" ")).toBe(2);
      if (typeof match === "string") expect(res.stderr, args.join(" ")).toContain(match);
      else expect(res.stderr, args.join(" ")).toMatch(match);
    }
  });

  test("rejects unknown, duplicate, and out-of-stage shard flags with exact CLI errors", async () => {
    for (const [args, stderr] of [
      [["gate", "ci", "--bogus", "linux-x64"], USAGE],
      [["gate", "ci", "--bogus", "1,2"], USAGE],
      [["gate", "pre-pr", "--shard-weights", "1,2"], "gate pre-pr: --shard-weights is not permitted on gate pre-pr\n"],
      [
        ["gate", "nightly", "--shard-weights", "1,1,1,1,1,1"],
        "gate nightly: --shard-weights is not permitted on gate nightly\n",
      ],
      [["gate", "ci", "--shard-leg", "macos-arm64"], "gate ci: invalid --shard-leg value macos-arm64\n"],
      [["gate", "ci", "--shard-weights", "1,,2"], "gate ci: invalid --shard-weights value 1,,2\n"],
      [["gate", "pre-pr", "--shard-leg", "linux-x64"], "gate pre-pr: --shard-leg is not permitted on gate pre-pr\n"],
      [
        [
          "gate",
          "ci",
          "--gate",
          "G6",
          "--mutation-lane",
          "slow",
          "--mutation-shard",
          "0/2",
          "--shard-leg",
          "linux-x64",
          "--shard-leg",
          "darwin-arm64",
        ],
        "gate ci: invalid --shard-leg value darwin-arm64\n",
      ],
      [
        [
          "gate",
          "ci",
          "--gate",
          "G6",
          "--mutation-lane",
          "slow",
          "--mutation-shard",
          "0/2",
          "--shard-weights",
          "1,2",
          "--shard-weights",
          "1,1",
        ],
        "gate ci: invalid --shard-weights value 1,1\n",
      ],
    ] as const) {
      expect(await run(args, { cwd: "/nonexistent", host: notARepoHost }), args.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr,
      });
    }
  });

  test("gate ci --mutation-shard reports exact missing and conflicting option errors", async () => {
    for (const [args, stderr] of [
      [
        ["gate", "ci", "--gate", "G6", "--mutation-shard", "0/2"],
        "gate ci: --mutation-shard requires --mutation-lane slow\n",
      ],
      [
        ["gate", "ci", "--mutation-lane", "slow", "--mutation-shard", "0/2"],
        "gate ci: --mutation-shard requires --gate G6\n",
      ],
      [
        ["gate", "ci", "--gate", "G4", "--mutation-lane", "slow", "--mutation-shard", "0/2"],
        "gate ci: --mutation-shard requires --gate G6\n",
      ],
      [
        ["gate", "ci", "--gate", "G6", "--mutation-lane", "fast", "--mutation-shard", "0/2"],
        "gate ci: --mutation-shard requires --mutation-lane slow\n",
      ],
      [
        ["gate", "ci", "--gate", "G6", "--mutation-lane", "slow", "--mutation-shard", "0/2", "--affected"],
        "gate ci: --mutation-shard cannot be combined with --affected or --incremental\n",
      ],
      [
        ["gate", "ci", "--gate", "G6", "--mutation-lane", "slow", "--mutation-shard", "0/2", "--incremental"],
        "gate ci: --mutation-shard cannot be combined with --affected or --incremental\n",
      ],
    ] as const) {
      expect(await run(args, { cwd: "/nonexistent", host: notARepoHost }), args.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr,
      });
    }
  });

  test("gate ci rejects shard controls without --mutation-shard before invoking now", async () => {
    for (const args of [
      ["gate", "ci", "--gate", "G6", "--mutation-lane", "slow", "--shard-leg", "linux-x64"],
      ["gate", "ci", "--gate", "G6", "--mutation-lane", "slow", "--shard-weights", "1,2"],
    ]) {
      let nowCalls = 0;
      const res = await run(args, {
        cwd: "/nonexistent",
        host: notARepoHost,
        now: () => {
          nowCalls += 1;
          return 0;
        },
      });
      expect(res, args.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr: "gate ci: --shard-leg and --shard-weights require --mutation-shard\n",
      });
      expect(nowCalls, args.join(" ")).toBe(0);
    }
  });

  test("gate ci accepts a shard leg order equal to the shard count", async () => {
    const res = await run(
      [
        "gate",
        "ci",
        "--gate",
        "G6",
        "--mutation-lane",
        "slow",
        "--mutation-shard",
        "0/2",
        "--shard-leg",
        "darwin-arm64,linux-x64",
        "--shard-weights",
        "1,2",
      ],
      { cwd: "/nonexistent", host: notARepoHost },
    );
    expect(res).toEqual({ code: 2, stdout: "", stderr: "gate ci: not a Git repository\n" });
  });
});

describe("gate slow-merge CLI validation", () => {
  const validArgs = [
    "gate",
    "slow-merge",
    "--shards",
    "shards-dir",
    "--expected-shards",
    "2",
    "--receipt",
    ".superman-ci/merged.json",
  ];

  test("dispatches valid slow-merge flags in any order with optional base/leg/weights to the gate", async () => {
    for (const args of [
      validArgs,
      ["gate", "slow-merge", "--base", "origin/main", ...validArgs.slice(2)],
      [
        "gate",
        "slow-merge",
        "--receipt",
        ".superman-ci/merged.json",
        "--shard-weights",
        "1,2.5",
        "--expected-shards",
        "2",
        "--shard-leg",
        "linux-x64,linux-arm64",
        "--shards",
        "shards-dir",
        "--base",
        "main",
      ],
      [
        "gate",
        "slow-merge",
        "--shards",
        "shards with space",
        "--expected-shards",
        "1",
        "--receipt",
        "receipt-",
        "--shard-leg",
        "darwin-arm64",
      ],
    ]) {
      const res = await run(args, { cwd: "/nonexistent", host: notARepoHost });
      expect(res, args.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr: "gate slow-merge: not a Git repository\n",
      });
    }
  });

  test("rejects missing, duplicate, unknown, malformed, and unsafe arguments with exit 2 and usage", async () => {
    const badCases: string[][] = [
      ["gate", "slow-merge"],
      ["gate", "slow-merge", "--shards", "shards", "--expected-shards", "2"],
      validArgs.filter((_, index) => index !== 2 && index !== 3),
      validArgs.filter((_, index) => index !== 6 && index !== 7),
      [...validArgs, "--unknown"],
      [...validArgs, "--shards", "other"],
      [...validArgs, "--expected-shards", "2"],
      [...validArgs, "--receipt", "other.json"],
      ["gate", "slow-merge", "--base"],
      ["gate", "slow-merge", "--base", "", "--shards", "s", "--expected-shards", "2", "--receipt", "r"],
      ["gate", "slow-merge", "--base", "-x", "--shards", "s", "--expected-shards", "2", "--receipt", "r"],
      ["gate", "slow-merge", "--base", "a", "--base", "b", ...validArgs.slice(2)],
      ["gate", "slow-merge", "--shards", "", "--expected-shards", "2", "--receipt", "r"],
      ["gate", "slow-merge", "--shards"],
      ["gate", "slow-merge", "--shards", "s", "--expected-shards", "0", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "s", "--expected-shards", "-1", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "s", "--expected-shards", "1.5", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "s", "--expected-shards", "abc", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "s", "--expected-shards", "06", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "s", "--expected-shards", "1a", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "s", "--expected-shards", "1 ", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "s", "--expected-shards", "65", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "shards", "--expected-shards", "2", "--receipt"],
      ["gate", "slow-merge", "--shards", "shards", "--expected-shards"],
      ["gate", "slow-merge", "--shards", "shards", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "s", "--expected-shards", "0", "--expected-shards", "2", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "s", "--expected-shards", "2", "--receipt", "r", "--shard-leg"],
      [
        "gate",
        "slow-merge",
        "--shards",
        "s",
        "--expected-shards",
        "2",
        "--receipt",
        "r",
        "--shard-leg",
        "linux-x64",
        "--shard-leg",
        "darwin-arm64",
      ],
      [
        "gate",
        "slow-merge",
        "--shards",
        "s",
        "--expected-shards",
        "2",
        "--receipt",
        "r",
        "--shard-weights",
        "1,2",
        "--shard-weights",
        "2,1",
      ],
      ["other", "slow-merge", ...validArgs.slice(2)],
      ["gate", "slow-merge", "--shards", "../shards", "--expected-shards", "2", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "shards", "--expected-shards", "2", "--receipt", "../merged.json"],
      ["gate", "slow-merge", "--shards", "shards", "--expected-shards", "2", "--receipt", ".superman-ci/../m"],
      ["gate", "slow-merge", "--shards", "bad\u0001path", "--expected-shards", "2", "--receipt", "r"],
      ["gate", "slow-merge", "--shards", "shards", "--expected-shards", "2", "--receipt", "bad\npath"],
      ["gate", "slow-merge", "positional"],
    ];
    for (const args of badCases) {
      expect(await run(args, { cwd: "/nonexistent" }), args.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr: USAGE,
      });
    }
  });

  test("rejects invalid --shard-leg and --shard-weights values and cardinalities with exit 2", async () => {
    const base = ["gate", "slow-merge", "--shards", "s", "--expected-shards", "2", "--receipt", "r"];
    const invalidLegs = ["macos-arm64", "linux-x64,", ",linux-x64", "linux-x64,unknown", "linux-x64,,linux-arm64"];
    for (const leg of invalidLegs) {
      const res = await run([...base, "--shard-leg", leg], { cwd: "/nonexistent", host: notARepoHost });
      expect(res.code, leg).toBe(2);
      expect(res.stderr, leg).toContain("--shard-leg");
      expect(res.stderr, leg).not.toBe(USAGE);
    }
    const tooManyLegs = await run([...base, "--shard-leg", "darwin-arm64,linux-x64,linux-arm64"], {
      cwd: "/nonexistent",
      host: notARepoHost,
    });
    expect(tooManyLegs.code).toBe(2);
    expect(tooManyLegs.stderr).toContain("--shard-leg");
    for (const weights of ["1,,2", "1,0", "1,-2", "1,2,3", "1", "nan,2", "1,2,"]) {
      const res = await run([...base, "--shard-weights", weights], { cwd: "/nonexistent", host: notARepoHost });
      expect(res.code, weights).toBe(2);
      expect(res.stderr, weights).toContain("--shard-weights");
      expect(res.stderr, weights).not.toBe(USAGE);
    }
  });

  test("nightly-merge accepts valid flags and rejects missing required flags with usage", async () => {
    const valid = [
      "gate",
      "nightly-merge",
      "--shards",
      "shards",
      "--expected-shards",
      "2",
      "--receipt",
      ".superman-ci/out.json",
    ];
    expect(await run(valid, { cwd: "/nonexistent", host: notARepoHost })).toEqual({
      code: 2,
      stdout: "",
      stderr: "gate nightly-merge: not a Git repository\n",
    });
    for (const missing of [
      ["gate", "nightly-merge", "--expected-shards", "2", "--receipt", ".superman-ci/out.json"],
      ["gate", "nightly-merge", "--shards", "shards", "--receipt", ".superman-ci/out.json"],
      ["gate", "nightly-merge", "--shards", "shards", "--expected-shards", "2"],
      ["gate", "nightly-merge", "--shards", "shards", "--expected-shards"],
      ["gate", "nightly-merge", "--shards", "shards", "--expected-shards", "1a", "--receipt", ".superman-ci/out.json"],
    ]) {
      expect(await run(missing, { cwd: "/nonexistent", host: notARepoHost }), missing.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr: USAGE,
      });
    }
  });

  test("nightly-merge refuses --base, --shard-leg, and --shard-weights with exit 2 usage", async () => {
    const base = [
      "gate",
      "nightly-merge",
      "--shards",
      "shards",
      "--expected-shards",
      "2",
      "--receipt",
      ".superman-ci/out.json",
    ];
    for (const extra of [
      ["--base", "origin/main"],
      ["--shard-leg", "linux-x64"],
      ["--shard-weights", "1,2"],
    ]) {
      expect(await run([...base, ...extra], { cwd: "/nonexistent" }), extra.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr: USAGE,
      });
      expect(await run([...base.slice(0, 2), ...extra, ...base.slice(2)], { cwd: "/nonexistent" })).toEqual({
        code: 2,
        stdout: "",
        stderr: USAGE,
      });
    }
  });
});
