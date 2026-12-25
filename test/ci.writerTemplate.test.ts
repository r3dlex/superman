import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { recordConfirmedStalePass } from "../src/cache/eligibility.ts";
import { signSafetyLedgerEnvelope } from "../src/cache/safetyLedgerEnvelope.ts";
import { runCachePublishCommand } from "../src/cache/writerCli.ts";
import { run as runCli } from "../src/cli.ts";
import { scanYamlComments } from "../src/core/syntax/yamlScanner.ts";
import type { ExecHost } from "../src/exec.ts";
import { type CiProfile, ciProfileErrors, ciTemplate } from "../src/templates/ci.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import {
  AUDIT_NOW,
  makeApprovedWriterProfiles,
  makeApprovedWriterRuntimes,
  makeLatestTrustedAudit,
  makeOperatorSeparation,
  makeSafetyLedgerPayload,
  signLedgerFixtureWith,
} from "./support/auditFixtures.ts";
import { makeEd25519Keys, sha } from "./support/gateCacheFixtures.ts";
import { loadRuleModuleFromSource, type RuleViolation, runRuleSetOnFiles } from "./support/ruleRunner.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const expr = (body: string): string => `${"$"}{{ ${body} }}`;

const compiledDenoProbe = () => ({ engine: "deno" as const, version: DENO_VERSION, form: "compiled" as const });
const sourceDenoProbe = () => ({ engine: "deno" as const, version: DENO_VERSION, form: "source" as const });

function runWriter(
  args: readonly string[],
  options: {
    cwd: string;
    env?: Record<string, string | undefined>;
    fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
    now?: () => Date;
    runtimeProbe?: () => { engine: "deno" | "node"; version: string; form: "source" | "compiled" | "unknown" };
  },
) {
  const defaultProbe = options.env?.SUPERMAN_RUNTIME_FORM === "source" ? sourceDenoProbe : compiledDenoProbe;
  return runCachePublishCommand(args, { ...options, runtimeProbe: options.runtimeProbe ?? defaultProbe });
}

async function withStubbedDeno<T>(standalone: boolean, work: () => Promise<T>): Promise<T> {
  const previous = Reflect.get(globalThis, "Deno");
  Reflect.set(globalThis, "Deno", { version: { deno: DENO_VERSION }, build: { standalone } });
  try {
    return await work();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, "Deno");
    else Reflect.set(globalThis, "Deno", previous);
  }
}

const LOCK_TOOLS: Record<string, string> = {
  ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools,
  deno: DENO_VERSION,
};

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function baseRestrictedRunner(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "acme-writer"],
    runnerGroup: "acme-org/writers",
    access: "main-restricted-writer",
    nativeInventory: { recordedAt: "2026-12-01", host: "writer-x64", tools: { deno: DENO_VERSION } },
    tools: { deno: DENO_VERSION },
    runtimeForm: "compiled",
    operatorSeparation: {
      credentialSeparationVerified: true,
      protectedWriterStorageVerified: true,
      persistentHostLimitsRecorded: true,
    },
    ...overrides,
  };
}

function fullWriterProfile(): Record<string, unknown> {
  const base = {
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "acme-org"],
    runnerGroup: "acme-org/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-12-01", host: "runner-x64", tools: LOCK_TOOLS },
    tools: { ...LOCK_TOOLS },
  };
  return {
    version: 1,
    repository: "acme/widgets",
    scheduleCron: "17 3 * * *",
    actions: {
      checkout: "a".repeat(40),
      uploadArtifact: "b".repeat(40),
      downloadArtifact: "c".repeat(40),
    },
    profiles: [
      { ...base, id: "macos-arm64", check: "gates (macos-15)", os: "macos", arch: "arm64", tools: { ...LOCK_TOOLS } },
      { ...base, id: "linux-x64", check: "gates (ubuntu-24.04)", tools: { ...LOCK_TOOLS } },
      { ...base, id: "linux-arm64", check: "gates (ubuntu-24.04-arm)", arch: "arm64", tools: { ...LOCK_TOOLS } },
    ],
    broadMutation: {
      canonicalPlatform: "linux-x64",
      weeklyCron: "45 2 * * 0",
      nativeBoundaryChecks: true,
    },
    jobLocalTools: [
      {
        name: "trivy",
        version: LOCK_TOOLS.trivy,
        sha256: "e".repeat(64),
        destDir: `${expr("runner.temp")}/tools/trivy`,
      },
    ],
    mutationEngines: [
      { language: "ts", tool: "stryker", scope: ["src/**"], options: [], leg: "linux-x64" },
      { language: "rust", tool: "cargo-mutants", scope: ["crates/**"], options: [], leg: "linux-arm64" },
    ],
    cacheWriter: baseRestrictedRunner({
      environment: "superman-cache-write",
      downloadArtifact: "d".repeat(40),
    }),
    wikiLint: baseRestrictedRunner({
      runsOn: ["self-hosted", "Linux", "ARM64", "acme-wiki-lint"],
      runnerGroup: "acme-org/wiki-lint",
      arch: "arm64",
      environment: "superman-wiki-lint",
      scheduleCron: "30 4 * * 1",
      runtimeForm: "source",
    }),
  };
}

async function runSup008(files: Record<string, string>): Promise<{ rule: string; violation: RuleViolation }[]> {
  const code = readFileSync(resolve(".archgate/adrs/SUP-008-tests-through-superman.rules.ts"), "utf8");
  return runRuleSetOnFiles(loadRuleModuleFromSource(code), files);
}

function notARepoHost(): ExecHost {
  return {
    Command: class {
      spawn() {
        return {
          pid: 1,
          stdout: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
          stderr: new ReadableStream<Uint8Array>({
            start: (c) => {
              c.enqueue(new TextEncoder().encode("fatal: not a git repository\n"));
              c.close();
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
}

test("rendered workflow with mutation engines, cacheWriter, and wikiLint passes SUP-008 and fails on schedule removal or raw runner", async () => {
  const profile = fullWriterProfile();
  expect(ciProfileErrors(profile, LOCK_TOOLS)).toEqual([]);
  const rendered = ciTemplate(profile as unknown as CiProfile);
  const workflow = ".github/workflows/superman.yml";

  expect(await runSup008({ [workflow]: rendered })).toEqual([]);
  expect(scanYamlComments(rendered)).toEqual([]);

  const withoutSchedule = rendered.replace(/^ {2}schedule:\n(?: {4}- cron: .*\n)+/mu, "");
  expect((await runSup008({ [workflow]: withoutSchedule })).map((i) => i.rule)).toEqual(["nightly-full-run"]);

  const withRawVitest = `${rendered}      - run: vitest run\n`;
  expect((await runSup008({ [workflow]: withRawVitest })).map((i) => i.rule)).toContain("tests-only-through-superman");

  const withDenoTest = `${rendered}      - run: deno test\n`;
  expect((await runSup008({ [workflow]: withDenoTest })).map((i) => i.rule)).toContain("tests-only-through-superman");
});

test.each<[string, (p: Record<string, unknown>) => void, string]>([
  ["non-object cacheWriter", (p) => (p.cacheWriter = null), "cacheWriter must be an object"],
  [
    "bad actions.downloadArtifact",
    (p) => ((p.actions as Record<string, unknown>).downloadArtifact = "v4"),
    "actions.downloadArtifact",
  ],
  [
    "missing both downloadArtifact SHAs",
    (p) => {
      delete (p.actions as Record<string, unknown>).downloadArtifact;
      delete (p.cacheWriter as Record<string, unknown>).downloadArtifact;
    },
    "cacheWriter: downloadArtifact must be a full 40-character SHA",
  ],
  [
    "bad cacheWriter.downloadArtifact",
    (p) => ((p.cacheWriter as Record<string, unknown>).downloadArtifact = "v4"),
    "cacheWriter: downloadArtifact",
  ],
  [
    "wrong cacheWriter environment",
    (p) => ((p.cacheWriter as Record<string, unknown>).environment = "prod"),
    "environment must be superman-cache-write",
  ],
  [
    "hosted label on cacheWriter",
    (p) => ((p.cacheWriter as Record<string, unknown>).runsOn = ["self-hosted", "ubuntu-latest"]),
    "hosted label ubuntu-latest",
  ],
  [
    "expression injection in runsOn",
    (p) => ((p.cacheWriter as Record<string, unknown>).runsOn = ["self-hosted", expr("'ubuntu-latest'")]),
    "runsOn labels must not contain expressions",
  ],
  [
    "expression injection in runnerGroup",
    (p) => ((p.cacheWriter as Record<string, unknown>).runnerGroup = expr("github.event.x")),
    "cacheWriter: runnerGroup is required",
  ],
  [
    "expression injection in check",
    (p) => ((p.profiles as Record<string, unknown>[])[0].check = expr("matrix.x")),
    "macos-arm64: check name is required",
  ],
  [
    "missing access on cacheWriter",
    (p) => delete (p.cacheWriter as Record<string, unknown>).access,
    "cacheWriter: access is required",
  ],
  [
    "missing inventory on cacheWriter",
    (p) => delete (p.cacheWriter as Record<string, unknown>).nativeInventory,
    "image digest or native-environment inventory",
  ],
  [
    "invalid os on cacheWriter",
    (p) => ((p.cacheWriter as Record<string, unknown>).os = "windows"),
    "cacheWriter: os is required",
  ],
  [
    "invalid arch on cacheWriter",
    (p) => ((p.cacheWriter as Record<string, unknown>).arch = "riscv64"),
    "cacheWriter: arch is required",
  ],
  [
    "macos x64 on cacheWriter",
    (p) => {
      (p.cacheWriter as Record<string, unknown>).os = "macos";
      (p.cacheWriter as Record<string, unknown>).arch = "x64";
    },
    "cacheWriter: macos runner must use arm64",
  ],
  [
    "null tools on cacheWriter",
    (p) => ((p.cacheWriter as Record<string, unknown>).tools = null),
    "cacheWriter: exact deno pin is required",
  ],
  [
    "mismatched deno pin on cacheWriter",
    (p) => ((p.cacheWriter as Record<string, unknown>).tools = { deno: "1.0.0" }),
    `cacheWriter: deno 1.0.0 is not the reviewed ${DENO_VERSION}`,
  ],
  [
    "invalid runtimeForm on cacheWriter",
    (p) => ((p.cacheWriter as Record<string, unknown>).runtimeForm = "node"),
    "cacheWriter: runtimeForm must be source or compiled",
  ],
  [
    "missing operatorSeparation",
    (p) => delete (p.cacheWriter as Record<string, unknown>).operatorSeparation,
    "operatorSeparation evidence is required",
  ],
  [
    "unverified credentialSeparation",
    (p) =>
      ((
        (p.cacheWriter as Record<string, unknown>).operatorSeparation as Record<string, unknown>
      ).credentialSeparationVerified = false),
    "operatorSeparation.credentialSeparationVerified must be true",
  ],
  [
    "unverified protectedWriterStorage",
    (p) =>
      ((
        (p.cacheWriter as Record<string, unknown>).operatorSeparation as Record<string, unknown>
      ).protectedWriterStorageVerified = false),
    "operatorSeparation.protectedWriterStorageVerified must be true",
  ],
  [
    "unrecorded persistentHostLimits",
    (p) =>
      ((
        (p.cacheWriter as Record<string, unknown>).operatorSeparation as Record<string, unknown>
      ).persistentHostLimitsRecorded = false),
    "operatorSeparation.persistentHostLimitsRecorded must be true",
  ],
  [
    "cacheWriter using default runnerGroup",
    (p) => {
      (p.cacheWriter as Record<string, unknown>).runnerGroup = " acme-org/default ";
      (p.cacheWriter as Record<string, unknown>).runsOn = ["self-hosted", "Linux", "X64", "acme-writer"];
    },
    "cacheWriter: default runnerGroup does not prove restricted access",
  ],
  [
    "cacheWriter reusing project route",
    (p) => {
      p.profiles = (p.profiles as Record<string, unknown>[]).map((row) => ({
        ...row,
        runnerGroup: "acme-org/ci-pool",
      }));
      (p.cacheWriter as Record<string, unknown>).runnerGroup = "acme-org/ci-pool";
      (p.cacheWriter as Record<string, unknown>).runsOn = ["self-hosted", "Linux", "X64", "acme-org"];
    },
    "cacheWriter: route must be isolated from untrusted project execution profiles",
  ],
  [
    "cacheWriter sharing project runnerGroup with case variant and extra label",
    (p) => {
      p.profiles = (p.profiles as Record<string, unknown>[]).map((row) => ({
        ...row,
        runnerGroup: "acme-org/ci-pool",
      }));
      (p.cacheWriter as Record<string, unknown>).runnerGroup = "ACME-ORG/CI-POOL";
      (p.cacheWriter as Record<string, unknown>).runsOn = ["self-hosted", "linux", "x64", "extra-writer-label"];
    },
    "cacheWriter: route must be isolated from untrusted project execution profiles",
  ],
  [
    "cacheWriter matching project runsOn with case variants and duplicate labels",
    (p) => {
      (p.cacheWriter as Record<string, unknown>).runnerGroup = "acme-org/separate";
      (p.cacheWriter as Record<string, unknown>).runsOn = ["SELF-HOSTED", "linux", "x64", "acme-org", "linux"];
    },
    "cacheWriter: route must be isolated from untrusted project execution profiles",
  ],
  [
    "wikiLint using default runnerGroup",
    (p) => {
      (p.wikiLint as Record<string, unknown>).runnerGroup = "default";
      (p.wikiLint as Record<string, unknown>).runsOn = ["self-hosted", "Linux", "ARM64", "acme-wiki-lint"];
    },
    "wikiLint: default runnerGroup does not prove restricted access",
  ],
  [
    "wikiLint reusing project route",
    (p) => {
      p.profiles = (p.profiles as Record<string, unknown>[]).map((row) => ({
        ...row,
        runnerGroup: "acme-org/ci-pool",
      }));
      (p.wikiLint as Record<string, unknown>).runnerGroup = "acme-org/ci-pool";
      (p.wikiLint as Record<string, unknown>).runsOn = ["self-hosted", "Linux", "X64", "acme-org"];
    },
    "wikiLint: route must be isolated from untrusted project execution profiles",
  ],
  [
    "wikiLint reusing cacheWriter route",
    (p) => {
      (p.wikiLint as Record<string, unknown>).runnerGroup = "acme-org/writers";
      (p.wikiLint as Record<string, unknown>).runsOn = ["self-hosted", "Linux", "X64", "acme-writer"];
    },
    "wikiLint: route must be isolated from cacheWriter",
  ],
  [
    "wikiLint sharing cacheWriter runnerGroup with different labels",
    (p) => {
      (p.wikiLint as Record<string, unknown>).runnerGroup = "ACME-ORG/WRITERS";
      (p.wikiLint as Record<string, unknown>).runsOn = ["self-hosted", "Linux", "ARM64", "distinct-wiki-label"];
    },
    "wikiLint: route must be isolated from cacheWriter",
  ],
  ["non-object wikiLint", (p) => (p.wikiLint = null), "wikiLint must be an object"],
  [
    "missing wikiLint environment",
    (p) => delete (p.wikiLint as Record<string, unknown>).environment,
    "dedicated non-cache-writer environment name",
  ],
  [
    "wikiLint reusing cache writer env",
    (p) => ((p.wikiLint as Record<string, unknown>).environment = "superman-cache-write"),
    "dedicated non-cache-writer environment name",
  ],
  [
    "wikiLint leading hyphen env",
    (p) => ((p.wikiLint as Record<string, unknown>).environment = "-bad-env"),
    "dedicated non-cache-writer environment name",
  ],
  [
    "wikiLint trailing bang env",
    (p) => ((p.wikiLint as Record<string, unknown>).environment = "bad-env!"),
    "dedicated non-cache-writer environment name",
  ],
  [
    "wikiLint bad scheduleCron",
    (p) => ((p.wikiLint as Record<string, unknown>).scheduleCron = "hourly"),
    "wikiLint: scheduleCron must be a valid daily or weekly cron",
  ],
])("ciProfileErrors refuses %s", (_label, mutate, expected) => {
  const profile = fullWriterProfile();
  mutate(profile);
  expect(ciProfileErrors(profile, LOCK_TOOLS).join("\n")).toContain(expected);
});

test("ciProfileErrors accepts macos arm64 writer and daily wikiLint cron, and rejects missing lock deno pin", () => {
  const validMacWriter = fullWriterProfile();
  (validMacWriter.cacheWriter as Record<string, unknown>).os = "macos";
  (validMacWriter.cacheWriter as Record<string, unknown>).arch = "arm64";
  (validMacWriter.wikiLint as Record<string, unknown>).scheduleCron = "30 4 * * *";
  expect(ciProfileErrors(validMacWriter, LOCK_TOOLS)).toEqual([]);

  const lockWithoutDeno = { ...LOCK_TOOLS };
  delete lockWithoutDeno.deno;
  expect(ciProfileErrors(validMacWriter, lockWithoutDeno).join("\n")).toContain(
    `cacheWriter: deno ${DENO_VERSION} is not the reviewed pin`,
  );
});

test("ciTemplate isolates project, broad-mutation, and g6-slow jobs from writer authority", () => {
  const rendered = ciTemplate(fullWriterProfile() as unknown as CiProfile);
  const header = rendered.slice(0, rendered.indexOf("jobs:"));
  const gates = rendered.slice(rendered.indexOf("  gates:"), rendered.indexOf("  g6-slow-cargo-mutants:"));
  const g6Slow = rendered.slice(rendered.indexOf("  g6-slow-cargo-mutants:"), rendered.indexOf("  nightly:"));
  const nightly = rendered.slice(rendered.indexOf("  nightly:"), rendered.indexOf("  broad-mutation:"));
  const broad = rendered.slice(rendered.indexOf("  broad-mutation:"), rendered.indexOf("  cache-writer:"));

  expect(header).toContain('- cron: "30 4 * * 1"');
  for (const untrusted of [gates, g6Slow, nightly, broad]) {
    expect(untrusted).not.toContain("environment:");
    expect(untrusted).not.toContain("secrets.");
    expect(untrusted).not.toContain("SUPERMAN_JOB_ROLE");
  }
  expect(gates).toContain("superman gate ci --affected --receipt .superman-ci/gates.json");
  expect(gates).toContain("superman gate ci --receipt .superman-ci/gates.json");
  expect(nightly).toContain('SUPERMAN_NIGHTLY_UNCACHED: "true"');
  expect(nightly).not.toContain("--affected");
});

test("ciTemplate schedules distinct data-only cache-writer and wiki-lint jobs with scoped secrets", async () => {
  const rendered = ciTemplate(fullWriterProfile() as unknown as CiProfile);
  const cacheWriter = rendered.slice(rendered.indexOf("  cache-writer:"), rendered.indexOf("  wiki-lint:"));
  const wikiLint = rendered.slice(rendered.indexOf("  wiki-lint:"));

  expect(cacheWriter).toContain("always() && !cancelled()");
  expect(cacheWriter).toContain("needs.nightly.result == 'failure'");
  expect(cacheWriter).toContain('environment: "superman-cache-write"');
  expect(cacheWriter).toContain("permissions: {}");
  expect(cacheWriter).toContain('SUPERMAN_EXECUTION_CLASS: "data-only-writer"');
  expect(cacheWriter).toContain('SUPERMAN_PROJECT_HOOKS_DISABLED: "1"');
  expect(cacheWriter).toContain('SUPERMAN_SOURCE_EXECUTION: "0"');
  for (const secretName of [
    "SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID",
    "SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY",
    "SUPERMAN_REMOTE_CACHE_SIGNING_KEY",
  ]) {
    expect(cacheWriter).toContain(`${secretName}: ${expr(`secrets.${secretName}`)}`);
  }
  const runScope = `${expr("github.run_id")}-${expr("github.run_attempt")}`;
  const expectedArtifacts = `.superman-ci/artifacts-${runScope}`;
  const expectedReceipt = `.superman-ci/cache-writer-${runScope}.json`;
  expect(cacheWriter).toContain(
    `superman cache publish --policy .superman-writer/policy.json --artifacts ${expectedArtifacts} --receipt ${expectedReceipt}`,
  );
  expect(cacheWriter).toContain(`path: ${expectedArtifacts}`);
  expect(cacheWriter).toContain(`path: ${expectedReceipt}`);
  expect(cacheWriter).not.toContain("actions/checkout");
  expect(cacheWriter).not.toContain("superman doctor");
  expect(cacheWriter).not.toContain("pull_request");

  const payloadScope = `superman-writer-payload-${runScope}-${expr("github.sha")}`;
  expect(cacheWriter).toContain(`pattern: ${payloadScope}-*`);
  expect(rendered).toContain(`name: ${payloadScope}-${expr("matrix.platform")}`);
  expect(rendered).toContain(`name: ${payloadScope}-nightly-${expr("matrix.platform")}`);
  expect(rendered).toContain(".superman-ci/writer-payload.json");
  expect(wikiLint).toContain('environment: "superman-wiki-lint"');
  expect(wikiLint).toContain("SUPERMAN_WIKI_LINT_DENO_VERSION");
  expect(wikiLint).not.toContain("SUPERMAN_WRITER_DENO_VERSION");
  expect(wikiLint).toContain("if: github.event_name == 'schedule' && github.event.schedule == '30 4 * * 1'");
  expect(wikiLint).toContain("superman wiki check --full --receipt .superman-ci/wiki-lint.json");
  expect(wikiLint).not.toContain("secrets.");
  expect(wikiLint).not.toContain("pnpm install");
  expect(wikiLint).not.toContain("superman doctor");

  const wikiRes = await runCli(["wiki", "check", "--full", "--receipt", ".superman-ci/wiki-lint.json"], {
    cwd: "/nonexistent",
    host: notARepoHost(),
  });
  expect(wikiRes.stderr).not.toMatch(/^usage: superman/u);
});

test("every generated step that starts superman hands its shell over with exec, so that a cancelled job's signal reaches it", () => {
  const starts = ciTemplate(fullWriterProfile() as unknown as CiProfile)
    .split("\n")
    .filter((line) => /(?<![\w./-])superman\s/u.test(line))
    .map((line) => line.trim().replaceAll(/\$\{\{ github\.(\w+) \}\}/gu, "$1"));
  expect([...new Set(starts)].sort()).toEqual([
    "- run: exec superman cache publish --policy .superman-writer/policy.json --artifacts .superman-ci/artifacts-run_id-run_attempt --receipt .superman-ci/cache-writer-run_id-run_attempt.json",
    "- run: exec superman doctor",
    "- run: exec superman gate ci --affected --receipt .superman-ci/gates.json",
    "- run: exec superman gate ci --gate G6 --mutation-lane slow --mutation-engine cargo-mutants --receipt .superman-ci/g6-slow-cargo-mutants.json",
    "- run: exec superman gate ci --receipt .superman-ci/gates.json",
    "- run: exec superman gate nightly --broad-audit --receipt .superman-ci/broad-mutation.json",
    "- run: exec superman gate nightly --receipt .superman-ci/broad-mutation-boundary.json",
    "- run: exec superman gate nightly --receipt .superman-ci/nightly.json",
    "- run: exec superman wiki check --full --receipt .superman-ci/wiki-lint.json",
  ]);
});

const TEMPLATE_GUARD_CASES: [string, (p: Record<string, unknown>) => void, string][] = [
  ["scheduleCron", (p) => (p.scheduleCron = "daily"), "scheduleCron"],
  ["checkout SHA", (p) => ((p.actions as Record<string, unknown>).checkout = "v4"), "actions.checkout"],
  ["uploadArtifact SHA", (p) => ((p.actions as Record<string, unknown>).uploadArtifact = "v4"), "uploadArtifact"],
  ["profile check", (p) => ((p.profiles as Record<string, unknown>[])[0].check = expr("matrix.x")), "check name"],
  ["profile id", (p) => ((p.profiles as Record<string, unknown>[])[0].id = "windows-x64"), "unknown platform id"],
  [
    "profile missing runnerGroup with restricted runner",
    (p) => delete (p.profiles as Record<string, unknown>[])[0].runnerGroup,
    "runnerGroup",
  ],
  [
    "profile runsOn",
    (p) => ((p.profiles as Record<string, unknown>[])[0].runsOn = ["self-hosted", "ubuntu-latest"]),
    "hosted label",
  ],
  [
    "profile runnerGroup",
    (p) => ((p.profiles as Record<string, unknown>[])[0].runnerGroup = expr("github.ref")),
    "runnerGroup",
  ],
  [
    "coverage target",
    (p) => (p.coverage = { target: 90, minimum: { lines: 90, statements: 90, branches: 90, functions: 90 } }),
    "coverage.target",
  ],
  ["jobLocalTools non-array", (p) => (p.jobLocalTools = "bad"), "jobLocalTools must be an array"],
  [
    "jobLocalTools bad name",
    (p) => ((p.jobLocalTools as Record<string, unknown>[])[0].name = "bad;name"),
    "invalid tool name",
  ],
  [
    "jobLocalTools bad sha256",
    (p) => ((p.jobLocalTools as Record<string, unknown>[])[0].sha256 = "not-hex"),
    "sha256 must be",
  ],
  [
    "jobLocalTools bad destDir",
    (p) => ((p.jobLocalTools as Record<string, unknown>[])[0].destDir = "/tmp/outside"),
    "destDir must be",
  ],
  [
    "engine tool",
    (p) => ((p.mutationEngines as Record<string, unknown>[])[1].tool = "cargo;id"),
    "mutation engine tool",
  ],
  [
    "route collision",
    (p) => ((p.cacheWriter as Record<string, unknown>).runnerGroup = "acme-org/default"),
    "isolated from untrusted",
  ],
  [
    "cacheWriter default runnerGroup",
    (p) => {
      p.profiles = (p.profiles as Record<string, unknown>[]).map((row) => ({ ...row, runnerGroup: "acme-org/ci" }));
      (p.cacheWriter as Record<string, unknown>).runnerGroup = "acme-org/default";
    },
    "default runnerGroup",
  ],
  [
    "cacheWriter macos x64",
    (p) => {
      (p.cacheWriter as Record<string, unknown>).os = "macos";
      (p.cacheWriter as Record<string, unknown>).arch = "x64";
    },
    "macos runner must use arm64",
  ],
  ["cacheWriter non-object", (p) => (p.cacheWriter = "bad"), "cacheWriter must be an object"],
  ["cacheWriter invalid os", (p) => ((p.cacheWriter as Record<string, unknown>).os = "windows"), "requires os"],
  ["cacheWriter invalid arch", (p) => ((p.cacheWriter as Record<string, unknown>).arch = "riscv64"), "requires arch"],
  [
    "cacheWriter bad downloadArtifact",
    (p) => ((p.cacheWriter as Record<string, unknown>).downloadArtifact = "v4"),
    "downloadArtifact",
  ],
  [
    "cacheWriter env",
    (p) => ((p.cacheWriter as Record<string, unknown>).environment = "prod"),
    "cacheWriter environment",
  ],
  [
    "cacheWriter runsOn",
    (p) => ((p.cacheWriter as Record<string, unknown>).runsOn = ["self-hosted", "ubuntu-latest"]),
    "hosted label",
  ],
  ["cacheWriter runnerGroup", (p) => ((p.cacheWriter as Record<string, unknown>).runnerGroup = ""), "runnerGroup"],
  ["cacheWriter access", (p) => delete (p.cacheWriter as Record<string, unknown>).access, "access policy"],
  [
    "cacheWriter inventory",
    (p) => delete (p.cacheWriter as Record<string, unknown>).nativeInventory,
    "image digest or native-environment inventory",
  ],
  [
    "cacheWriter operatorSeparation",
    (p) => delete (p.cacheWriter as Record<string, unknown>).operatorSeparation,
    "operatorSeparation",
  ],
  ["cacheWriter runtimeForm", (p) => ((p.cacheWriter as Record<string, unknown>).runtimeForm = "node"), "runtimeForm"],
  ["cacheWriter null tools", (p) => ((p.cacheWriter as Record<string, unknown>).tools = null), "deno pin"],
  ["cacheWriter deno pin", (p) => ((p.cacheWriter as Record<string, unknown>).tools = { deno: "bad;id" }), "deno pin"],
  ["wikiLint non-object", (p) => (p.wikiLint = "bad"), "wikiLint must be an object"],
  [
    "wikiLint env",
    (p) => ((p.wikiLint as Record<string, unknown>).environment = "superman-cache-write"),
    "wikiLint environment",
  ],
  ["wikiLint empty env", (p) => ((p.wikiLint as Record<string, unknown>).environment = ""), "wikiLint environment"],
  [
    "wikiLint bad env",
    (p) => ((p.wikiLint as Record<string, unknown>).environment = "-bad-env"),
    "wikiLint environment",
  ],
  [
    "wikiLint trailing bang env",
    (p) => ((p.wikiLint as Record<string, unknown>).environment = "bad-env!"),
    "wikiLint environment",
  ],
  [
    "wikiLint cron",
    (p) => ((p.wikiLint as Record<string, unknown>).scheduleCron = "bad'cron"),
    "wikiLint scheduleCron",
  ],
  [
    "wikiLint runsOn",
    (p) => ((p.wikiLint as Record<string, unknown>).runsOn = ["self-hosted", "macos-15"]),
    "hosted label",
  ],
  ["wikiLint runnerGroup", (p) => ((p.wikiLint as Record<string, unknown>).runnerGroup = expr("x")), "runnerGroup"],
  ["wikiLint access", (p) => delete (p.wikiLint as Record<string, unknown>).access, "access policy"],
  [
    "wikiLint inventory",
    (p) => delete (p.wikiLint as Record<string, unknown>).nativeInventory,
    "image digest or native-environment inventory",
  ],
  [
    "wikiLint operatorSeparation",
    (p) => delete (p.wikiLint as Record<string, unknown>).operatorSeparation,
    "operatorSeparation",
  ],
  ["wikiLint runtimeForm", (p) => ((p.wikiLint as Record<string, unknown>).runtimeForm = "node"), "runtimeForm"],
  ["wikiLint null tools", (p) => ((p.wikiLint as Record<string, unknown>).tools = null), "deno pin"],
  ["wikiLint deno pin", (p) => ((p.wikiLint as Record<string, unknown>).tools = { deno: "1.0 #evil" }), "deno pin"],
  [
    "broadMutation cron",
    (p) => ((p.broadMutation as Record<string, unknown>).weeklyCron = "bad'cron"),
    "broadMutation weeklyCron",
  ],
];

test("ciTemplate defensively rejects unvalidated cron, actions, routes, engines, environment, and runtimeForm values", () => {
  const missingSha = fullWriterProfile();
  delete (missingSha.cacheWriter as Record<string, unknown>).downloadArtifact;
  expect(ciTemplate(missingSha as unknown as CiProfile)).toContain(`actions/download-artifact@${"c".repeat(40)}`);

  delete (missingSha.actions as Record<string, unknown>).downloadArtifact;
  expect(() => ciTemplate(missingSha as unknown as CiProfile)).toThrow("downloadArtifact");

  for (const [label, mutate, expected] of TEMPLATE_GUARD_CASES) {
    const candidate = fullWriterProfile();
    mutate(candidate);
    expect(() => ciTemplate(candidate as unknown as CiProfile), label).toThrow(expected);
  }

  const dedupCron = fullWriterProfile();
  (dedupCron.wikiLint as Record<string, unknown>).scheduleCron = "17 3 * * *";
  expect(ciTemplate(dedupCron as unknown as CiProfile).match(/- cron: "17 3 \* \* \*"/gu)?.length).toBe(1);
});

function makeNightlyProducerReceipt(runId: string, attempt: number, commitSha: string) {
  return {
    schema: "superman.receipt/1",
    kind: "gate.nightly",
    repo: "acme/widgets",
    branch: "main",
    headSha: commitSha,
    testedMergeSha: commitSha,
    evaluatedSha: commitSha,
    verdict: "fail",
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    executionIdentity: {
      runId,
      attempt,
      ref: "refs/heads/main",
      eventName: "schedule",
      repository: "acme/widgets",
      platform: "linux-x64",
      profileId: "linux-x64-native",
      profileHash: sha("8"),
      environmentKind: "existing-native",
    },
    runtimeIdentity: {
      host: "deno",
      version: "2.9.8",
      channel: "stable",
      form: "source",
      executableSha256: "2".repeat(64),
      nodeHost: { version: "v26.15.0", nodeDenoGlobal: "undefined" },
    },
    results: [{ gate: "G2", status: "fail" }],
  };
}

function makeBaseWriterEnv(
  commitSha: string,
  signingKey: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    SUPERMAN_JOB_ROLE: "cache-writer",
    SUPERMAN_EXECUTION_CLASS: "data-only-writer",
    SUPERMAN_WRITER_ENVIRONMENT: "superman-cache-write",
    SUPERMAN_PROJECT_HOOKS_DISABLED: "1",
    SUPERMAN_SOURCE_EXECUTION: "0",
    SUPERMAN_RUNTIME_FORM: "compiled",
    SUPERMAN_WRITER_DENO_VERSION: DENO_VERSION,
    GITHUB_REPOSITORY: "acme/widgets",
    GITHUB_REF: "refs/heads/main",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_SHA: commitSha,
    SUPERMAN_REMOTE_CACHE_SIGNING_KEY: signingKey,
    ...extra,
  };
}

function makeWriterFixture(
  options: { nestedSubdir?: boolean; ledgerState?: "on" | "quarantined"; publishRemote?: boolean } = {},
) {
  const dir = makeTempDir("superman-writer-cli-");
  const policyDir = join(dir, ".superman-writer");
  const artifactsDir = join(dir, ".superman-ci", "artifacts");
  const payloadDir = options.nestedSubdir ? join(artifactsDir, "nightly-bundle") : artifactsDir;
  mkdirSync(policyDir, { recursive: true });
  mkdirSync(payloadDir, { recursive: true });
  const keys = makeEd25519Keys();
  const payloadFile = join(payloadDir, "audit-data.json");
  const payloadBytes = Buffer.from('{"audit":"ok"}\n', "utf8");
  writeFileSync(payloadFile, payloadBytes);
  const actualDigest = `sha256-${createHash("sha256").update(payloadBytes).digest("hex")}`;
  const commitSha = "a".repeat(40);
  const safetyPayload = makeSafetyLedgerPayload(sha("a"), {
    state: options.ledgerState ?? "quarantined",
    providerQuarantines: options.ledgerState === "on" ? [] : ["ts"],
    audit: {
      workflow: ".github/workflows/superman.yml",
      runId: "501",
      attempt: 1,
      runNumber: 50,
      commitSha,
      completedAt: "2026-12-16T10:00:00.000Z",
      artifactDigest: actualDigest,
    },
  });
  writeFileSync(
    join(policyDir, "policy.json"),
    JSON.stringify({
      repo: "acme/widgets",
      baseBranch: "main",
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      expectedRuntimeForm: "compiled",
      expectedDenoVersion: DENO_VERSION,
      publishSafetyLedgerRemote: options.publishRemote ?? false,
    }),
  );
  writeFileSync(
    join(payloadDir, "writer-payload.json"),
    JSON.stringify({
      artifactFile: "audit-data.json",
      producerReceipt: makeNightlyProducerReceipt("501", 1, commitSha),
      safetyLedgerPayload: safetyPayload,
    }),
  );
  const writerEnv = makeBaseWriterEnv(commitSha, keys.privateKeyPem, {
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_RUN_ID: "501",
    SUPERMAN_PRODUCER_NIGHTLY_RESULT: "failure",
  });
  return { dir, artifactsDir, payloadDir, payloadFile, actualDigest, safetyPayload, writerEnv };
}

test("superman cache publish binds trusted policy outside artifacts, reads v4 subdirs, and writes signed ledger bytes", async () => {
  const { dir, actualDigest, writerEnv } = makeWriterFixture({ nestedSubdir: true });
  const ok = await runWriter(
    [
      "--policy",
      ".superman-writer/policy.json",
      "--artifacts",
      ".superman-ci/artifacts",
      "--receipt",
      ".superman-ci/cache-writer.json",
    ],
    { cwd: dir, env: writerEnv, now: AUDIT_NOW },
  );
  expect(ok.code, ok.stderr).toBe(0);
  expect(ok.stdout).toBe("cache publish: ok\n");
  const receipt = JSON.parse(readFileSync(join(dir, ".superman-ci/cache-writer.json"), "utf8")) as {
    verdict: string;
    safetyLedgerPublished: boolean;
    signedLedgerPath?: string;
    signedLedgerSha256?: string;
    artifactDigest: string;
    expectedWriterRuntime: { form: string; denoVersion: string };
    writerRuntime: { engine: string; version: string; form: string; envForm: string; envDenoVersion: string };
  };
  expect(receipt).toMatchObject({
    verdict: "pass",
    safetyLedgerPublished: true,
    signedLedgerPath: ".superman-ci/cache-writer.json.signed-ledger.json",
    artifactDigest: actualDigest,
    expectedWriterRuntime: { form: "compiled", denoVersion: DENO_VERSION },
    writerRuntime: { envForm: "compiled", envDenoVersion: DENO_VERSION },
  });
  expect(receipt.signedLedgerSha256).toMatch(/^sha256-[a-f0-9]{64}$/u);
  const signedFile = readFileSync(join(dir, ".superman-ci/cache-writer.json.signed-ledger.json"), "utf8");
  expect(signedFile).toContain('"signature"');
});

function makePushProducerReceipt(commitSha: string) {
  return {
    schema: "superman.receipt/1",
    kind: "gate.ci",
    repo: "acme/widgets",
    branch: "main",
    headSha: commitSha,
    testedMergeSha: commitSha,
    evaluatedSha: commitSha,
    verdict: "pass",
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    executionIdentity: {
      runId: "900",
      attempt: 1,
      ref: "refs/heads/main",
      eventName: "push",
      repository: "acme/widgets",
      platform: "linux-x64",
      profileId: "linux-x64-ci",
      profileHash: sha("b"),
      environmentKind: "existing-native",
    },
    runtimeIdentity: {
      host: "deno",
      version: "2.9.8",
      channel: "stable",
      form: "source",
      executableSha256: "d".repeat(64),
      nodeHost: { version: "v26.15.0", nodeDenoGlobal: "undefined" },
    },
    results: [{ gate: "G3", target: "repo:knip", status: "pass" }],
  };
}

function makePushCacheEntryPayload(commitSha: string) {
  return {
    cacheEntries: [
      {
        artifactFile: "g3-knip.json",
        entry: {
          schema: "superman.gate-cache-entry/1",
          key: sha("1"),
          innerKeyDigest: sha("1"),
          gate: "G3",
          target: "repo:knip",
          tier: "remote",
          namespace: "main",
          producerRefKind: "main",
          producerBranch: "main",
          producerSha: commitSha,
          producerRunId: "900",
          producerAttempt: 1,
          corpusScope: "full-corpus",
          repo: "acme/widgets",
          recordedAt: "2026-12-16T12:00:00.000Z",
          result: { status: "pass", toolVersion: "6.43.0" },
        },
        producerReceipt: makePushProducerReceipt(commitSha),
        producerExecutionIdentity: {
          os: "linux",
          arch: "x64",
          platform: "linux-x64",
          provider: "self-hosted",
          profilePolicyHash: sha("b"),
          runnerSoftware: "actions-runner-2.338.2",
          hostCharacteristics: { kernel: "6.8.0", libc: "glibc-2.39", cpu: "x86_64", virtualization: "none" },
        },
        producerRuntimeIdentity: {
          engine: "deno",
          version: "2.9.8",
          channel: "stable",
          launchForm: "source",
          hostExecutableDigest: sha("d"),
          nodeToolHostVersion: "v26.15.0",
          nodeToolHostDigest: sha("c"),
          realNodeHostVerified: true,
          v8Version: "14.2.231.9",
          bundledCheckerVersion: "5.9.2",
          declarationsDigest: sha("2"),
          effectiveConfigDigest: sha("3"),
          capabilityPolicyDigest: sha("4"),
          envPolicyDigest: sha("5"),
          assetsDigest: sha("6"),
          profileApproved: true,
        },
      },
    ],
  };
}

function makePushWriterWorkspace() {
  const dir = makeTempDir("superman-writer-push-");
  const policyDir = join(dir, ".superman-writer");
  const artifactsDir = join(dir, ".superman-ci", "artifacts", "gates-linux-x64");
  mkdirSync(policyDir, { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });
  const keys = makeEd25519Keys();
  const commitSha = "a".repeat(40);
  const policyHash = sha("a");
  const signedLedger = signLedgerFixtureWith(signSafetyLedgerEnvelope, {
    payload: makeSafetyLedgerPayload(policyHash, {
      repo: "acme/widgets",
      baseBranch: "main",
      state: "on",
      providers: {},
      providerQuarantines: [],
      cacheQuarantines: [],
    }),
    privateKeyPem: keys.privateKeyPem,
    publicKeyPem: keys.publicKeyPem,
    signedAt: "2026-12-16T10:00:00.000Z",
  });
  writeFileSync(join(policyDir, "safety-ledger.json"), signedLedger.serialized);
  writeFileSync(join(artifactsDir, "g3-knip.json"), '{"gate":"G3"}\n');
  const basePolicy = {
    repo: "acme/widgets",
    baseBranch: "main",
    config: { url: "https://cache.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
    approvedProfiles: [
      {
        profileId: "linux-x64-ci",
        profilePolicyHash: sha("b"),
        platform: "linux-x64",
        environmentKind: "existing-native",
      },
    ],
    approvedRuntimes: [
      { engine: "deno", version: "2.9.8", channel: "stable", launchForm: "source", hostExecutableDigest: sha("d") },
    ],
    operatorSeparation: makeOperatorSeparation(),
    expectedRuntimeForm: "compiled",
    expectedDenoVersion: DENO_VERSION,
    safetyLedgerEnvelopePath: ".superman-writer/safety-ledger.json",
    policyHash,
    latestTrustedAudit: makeLatestTrustedAudit(),
  };
  writeFileSync(join(policyDir, "policy.json"), JSON.stringify(basePolicy));
  writeFileSync(join(artifactsDir, "writer-payload.json"), JSON.stringify(makePushCacheEntryPayload(commitSha)));
  const pushEnv = makeBaseWriterEnv(commitSha, keys.privateKeyPem, {
    GITHUB_REPOSITORY: "acme/widgets",
    GITHUB_EVENT_NAME: "push",
    GITHUB_RUN_ID: "900",
    SUPERMAN_PRODUCER_GATES_RESULT: "success",
    SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "AKIAWRITEEXAMPLE",
    SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "secret-write-example",
  });
  return { dir, pushEnv, keys, commitSha, basePolicy, signedLedger };
}

test("superman cache publish publishes remote cache entries on passing main push and distinguishes code 2 vs 1 failures", async () => {
  const { dir, pushEnv } = makePushWriterWorkspace();
  const putUrls: string[] = [];
  const okFetch = async (url: string) => {
    putUrls.push(url);
    return new Response("", { status: 200 });
  };
  const baseArgs = (receipt: string) => [
    "--policy",
    ".superman-writer/policy.json",
    "--artifacts",
    ".superman-ci/artifacts",
    "--receipt",
    receipt,
  ];
  const published = await runWriter(baseArgs(".superman-ci/push-writer.json"), {
    cwd: dir,
    env: pushEnv,
    fetchFn: okFetch,
    now: AUDIT_NOW,
  });
  expect(published.code, published.stderr).toBe(0);
  expect(putUrls).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, ".superman-ci/push-writer.json"), "utf8"))).toMatchObject({
    verdict: "pass",
    cacheEntriesPublished: 1,
    safetyLedgerPublished: false,
  });

  const transportFail = await runWriter(baseArgs(".superman-ci/push-500.json"), {
    cwd: dir,
    env: pushEnv,
    fetchFn: async () => new Response("err", { status: 500 }),
    now: AUDIT_NOW,
  });
  expect(transportFail.code).toBe(2);

  const schedRefused = await runWriter(baseArgs(".superman-ci/sched-refused.json"), {
    cwd: dir,
    env: { ...pushEnv, GITHUB_EVENT_NAME: "schedule", SUPERMAN_PRODUCER_NIGHTLY_RESULT: "success" },
    fetchFn: okFetch,
    now: AUDIT_NOW,
  });
  expect(schedRefused.code).toBe(1);
  expect(schedRefused.stderr).toContain("passing main push runs");
});

const ENV_FAILURE_CASES: [string, Record<string, string | undefined>, string][] = [
  ["pull_request event", { GITHUB_EVENT_NAME: "pull_request" }, "unsupported producer event"],
  ["wrong repository", { GITHUB_REPOSITORY: "other/repo" }, "repository mismatch"],
  ["wrong ref", { GITHUB_REF: "refs/heads/feature" }, "producer ref must match"],
  ["missing run id", { GITHUB_RUN_ID: "" }, "GITHUB_RUN_ID is required"],
  ["invalid attempt", { GITHUB_RUN_ATTEMPT: "0" }, "GITHUB_RUN_ATTEMPT must be a positive integer"],
  ["bad sha", { GITHUB_SHA: "short" }, "GITHUB_SHA must be a 40-character hex SHA"],
  ["wrong runtime form", { SUPERMAN_RUNTIME_FORM: "source" }, "writer runtimeForm mismatch"],
  ["wrong deno version", { SUPERMAN_WRITER_DENO_VERSION: "1.0.0" }, "writer deno version mismatch"],
  ["missing nightly result", { SUPERMAN_PRODUCER_NIGHTLY_RESULT: undefined }, "nightly result success or failure"],
  [
    "failed push gates result",
    { GITHUB_EVENT_NAME: "push", SUPERMAN_PRODUCER_GATES_RESULT: "failure" },
    "gates result success",
  ],
];

test("superman cache publish fails closed on policy inside artifacts and missing or mismatched GHA env", async () => {
  const { dir, artifactsDir, writerEnv } = makeWriterFixture();
  writeFileSync(
    join(artifactsDir, "evil-policy.json"),
    readFileSync(join(dir, ".superman-writer/policy.json"), "utf8"),
  );
  const inside = await runWriter(
    [
      "--policy",
      ".superman-ci/artifacts/evil-policy.json",
      "--artifacts",
      ".superman-ci/artifacts",
      "--receipt",
      ".superman-ci/inside.json",
    ],
    { cwd: dir, env: writerEnv, now: AUDIT_NOW },
  );
  expect(inside.code).toBe(2);
  expect(inside.stderr).toContain("outside the untrusted artifacts directory");

  const baseArgs = [
    "--policy",
    ".superman-writer/policy.json",
    "--artifacts",
    ".superman-ci/artifacts",
    "--receipt",
    ".superman-ci/out.json",
  ];
  for (const [label, envPatch, expected] of ENV_FAILURE_CASES) {
    const res = await withStubbedDeno(true, () =>
      runCli(["cache", "publish", ...baseArgs], {
        cwd: dir,
        env: { ...writerEnv, ...envPatch },
        now: () => AUDIT_NOW().getTime(),
      }),
    );
    expect(res.code, label).toBe(1);
    expect(res.stderr, label).toContain(expected);
  }
});

test("superman cache publish refuses failed nightly state on, missing producerReceipt, empty payload, tampered digests, symlinks, and bad flags", async () => {
  const { dir, artifactsDir, payloadDir, payloadFile, safetyPayload, writerEnv } = makeWriterFixture();
  const baseArgs = [
    "--policy",
    ".superman-writer/policy.json",
    "--artifacts",
    ".superman-ci/artifacts",
    "--receipt",
    ".superman-ci/out.json",
  ];
  writeFileSync(
    join(payloadDir, "writer-payload.json"),
    JSON.stringify({
      artifactFile: "audit-data.json",
      producerReceipt: makeNightlyProducerReceipt("501", 1, "a".repeat(40)),
      safetyLedgerPayload: { ...safetyPayload, state: "on", providerQuarantines: [] },
    }),
  );
  const failedNightlyOn = await runWriter(baseArgs, { cwd: dir, env: writerEnv, now: AUDIT_NOW });
  expect(failedNightlyOn.code).toBe(1);
  expect(failedNightlyOn.stderr).toContain("failed nightly cannot publish safety ledger state on");

  writeFileSync(join(payloadDir, "writer-payload.json"), JSON.stringify({ safetyLedgerPayload: safetyPayload }));
  expect((await runWriter(baseArgs, { cwd: dir, env: writerEnv, now: AUDIT_NOW })).stderr).toContain("producerReceipt");
  writeFileSync(join(payloadDir, "writer-payload.json"), JSON.stringify({ cacheEntries: [] }));
  expect((await runWriter(baseArgs, { cwd: dir, env: writerEnv, now: AUDIT_NOW })).stderr).toContain(
    "no safetyLedgerPayload or cacheEntries",
  );

  writeFileSync(
    join(payloadDir, "writer-payload.json"),
    JSON.stringify({
      artifactFile: "audit-data.json",
      producerReceipt: makeNightlyProducerReceipt("501", 1, "a".repeat(40)),
      safetyLedgerPayload: safetyPayload,
    }),
  );
  writeFileSync(payloadFile, '{"audit":"tampered"}\n');
  const tamperedRes = await runWriter(baseArgs, { cwd: dir, env: writerEnv, now: AUDIT_NOW });
  expect(tamperedRes.code).toBe(1);
  expect(tamperedRes.stderr).toContain("mismatches expected producing audit run");

  symlinkSync(payloadFile, join(artifactsDir, "link.json"));
  writeFileSync(join(payloadDir, "writer-payload.json"), JSON.stringify({ artifactFile: "link.json" }));
  const linkRes = await runWriter(baseArgs, { cwd: dir, env: writerEnv, now: AUDIT_NOW });
  expect(linkRes.code).toBe(2);
  expect(linkRes.stderr).toContain("symlink");
});

test("CLI rejects unknown cache/wiki subcommands and malformed cache publish flags", async () => {
  const { dir } = makeWriterFixture();
  expect((await runCli(["cache", "publish", "--bogus"], { cwd: dir })).stderr).toContain(
    "usage: superman cache publish",
  );
  const cacheUnknown = await runCli(["cache", "unknown"], { cwd: dir });
  expect(cacheUnknown.stderr).toContain("usage: superman --version");
  expect(cacheUnknown.stderr).not.toContain("usage: superman cache publish");
  expect((await runCli(["wiki", "unknown"], { cwd: dir })).stderr).toContain("usage: superman");
  const otherPublish = await runCli(["other", "publish"], { cwd: dir });
  expect(otherPublish.stderr).toContain("usage: superman --version");
  expect(otherPublish.stderr).not.toContain("usage: superman cache publish");
  expect((await runCli(["other", "check"], { cwd: dir })).stderr).toContain("usage: superman");
});

test("ciProfileErrors catches whitespace-padded route collisions, wikiLint label overlap, and non-object actions", () => {
  const padded = fullWriterProfile();
  (padded.cacheWriter as Record<string, unknown>).runnerGroup = " acme-org/default ";
  expect(ciProfileErrors(padded, LOCK_TOOLS).join("\n")).toContain("cacheWriter: route must be isolated");

  const sameLabels = fullWriterProfile();
  (sameLabels.wikiLint as Record<string, unknown>).runsOn = ["acme-writer", "x64", "linux", "self-hosted"];
  expect(ciProfileErrors(sameLabels, LOCK_TOOLS).join("\n")).toContain(
    "wikiLint: route must be isolated from cacheWriter",
  );

  const nonArrayRunsOn = fullWriterProfile();
  (nonArrayRunsOn.cacheWriter as Record<string, unknown>).runsOn = "self-hosted";
  expect(ciProfileErrors(nonArrayRunsOn, LOCK_TOOLS).join("\n")).toContain("cacheWriter: runsOn is required");

  const noActions = fullWriterProfile();
  delete noActions.actions;
  delete (noActions.cacheWriter as Record<string, unknown>).downloadArtifact;
  expect(ciProfileErrors(noActions, LOCK_TOOLS).join("\n")).toContain("downloadArtifact");
});

test("superman cache publish validates flag syntax and policy file integrity", async () => {
  const { dir, writerEnv } = makeWriterFixture();
  const runPol = (policyPath: string) =>
    runWriter(["--policy", policyPath, "--artifacts", ".superman-ci/artifacts", "--receipt", ".superman-ci/out.json"], {
      cwd: dir,
      env: writerEnv,
      now: AUDIT_NOW,
    });

  const dupFlag = await runWriter(["--policy", "a", "--policy", "b", "--receipt", "c"], {
    cwd: dir,
    env: writerEnv,
  });
  expect(dupFlag.code).toBe(2);
  expect(dupFlag.stderr).toContain("usage: superman cache publish");
  for (const badSyntax of [
    ["--policy", "-bad", "--artifacts", "b", "--receipt", "c"],
    ["--policy", "", "--artifacts", "b", "--receipt", "c"],
    ["--policy", "a", "--artifacts", "../esc", "--receipt", "c"],
    ["--policy", "a", "--artifacts", "b", "--receipt", "c", "--extra", "d"],
  ]) {
    const res = await runWriter(badSyntax, { cwd: dir });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("usage: superman cache publish");
  }
  expect((await runPol(".superman-writer/missing.json")).stderr).toContain("missing file");
  expect((await runPol(".superman-writer")).stderr).toContain("not a regular file");

  writeFileSync(join(dir, ".superman-writer/huge.json"), "x".repeat(1_048_577));
  expect((await runPol(".superman-writer/huge.json")).stderr).toContain("exceeds");
  writeFileSync(join(dir, ".superman-writer/bad.json"), "{bad");
  expect((await runPol(".superman-writer/bad.json")).stderr).toContain("not valid JSON");
  writeFileSync(join(dir, ".superman-writer/proto.json"), '{"__proto__":{"a":1}}');
  expect((await runPol(".superman-writer/proto.json")).stderr).toContain("safe JSON object");
});

test("superman cache publish enforces required policy trust-anchor fields and payload layout", async () => {
  const { dir, artifactsDir, payloadDir, writerEnv } = makeWriterFixture();
  const runPub = (policyPath: string) =>
    runWriter(["--policy", policyPath, "--artifacts", ".superman-ci/artifacts", "--receipt", ".superman-ci/out.json"], {
      cwd: dir,
      env: writerEnv,
      now: AUDIT_NOW,
    });
  const validPolicy = JSON.parse(readFileSync(join(dir, ".superman-writer/policy.json"), "utf8")) as Record<
    string,
    unknown
  >;
  for (const field of [
    "repo",
    "baseBranch",
    "config",
    "operatorSeparation",
    "approvedProfiles",
    "approvedRuntimes",
    "expectedRuntimeForm",
    "expectedDenoVersion",
  ]) {
    const broken = { ...validPolicy, [field]: field === "expectedRuntimeForm" ? "invalid" : undefined };
    writeFileSync(join(dir, ".superman-writer/broken.json"), JSON.stringify(broken));
    expect((await runPub(".superman-writer/broken.json")).stderr, field).toContain("trust-anchor");
  }

  writeFileSync(join(payloadDir, "writer-payload.json"), '{"cacheEntries":[{"__proto__":{"x":1}}]}');
  expect((await runPub(".superman-writer/policy.json")).stderr).toContain("safe JSON object");
  writeFileSync(join(payloadDir, "writer-payload.json"), "{not-json");
  expect((await runPub(".superman-writer/policy.json")).stderr).toContain("not valid JSON");
  writeFileSync(join(payloadDir, "writer-payload.json"), JSON.stringify({ artifactFile: "../escape.json" }));
  expect((await runPub(".superman-writer/policy.json")).stderr).toContain("safe relative path");

  rmSync(join(payloadDir, "writer-payload.json"));
  expect((await runPub(".superman-writer/policy.json")).stderr).toContain("missing artifact file");
  mkdirSync(join(artifactsDir, "sub1"), { recursive: true });
  mkdirSync(join(artifactsDir, "sub2"), { recursive: true });
  writeFileSync(join(artifactsDir, "sub1", "writer-payload.json"), JSON.stringify({ safetyLedgerPayload: {} }));
  writeFileSync(join(artifactsDir, "sub2", "writer-payload.json"), JSON.stringify({ safetyLedgerPayload: {} }));
  expect((await runPub(".superman-writer/policy.json")).stderr).toContain(
    "multiple payloads supplied safetyLedgerPayload",
  );
});

function setupSourceNightlyFixture() {
  const fx = makeWriterFixture({ ledgerState: "on", publishRemote: true });
  const policyObj = JSON.parse(readFileSync(join(fx.dir, ".superman-writer/policy.json"), "utf8")) as Record<
    string,
    unknown
  >;
  policyObj.expectedRuntimeForm = "source";
  writeFileSync(join(fx.dir, ".superman-writer/policy.json"), JSON.stringify(policyObj));
  const okNightlyEnv = {
    ...fx.writerEnv,
    SUPERMAN_RUNTIME_FORM: "source",
    SUPERMAN_PRODUCER_NIGHTLY_RESULT: "success",
    SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "AKIAWRITEEXAMPLE",
    SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "secret-write-example",
  };
  const passingReceipt = { ...makeNightlyProducerReceipt("501", 1, "a".repeat(40)), verdict: "pass" };
  writeFileSync(
    join(fx.payloadDir, "writer-payload.json"),
    JSON.stringify({
      artifactFile: "audit-data.json",
      producerReceipt: passingReceipt,
      safetyLedgerPayload: fx.safetyPayload,
    }),
  );
  return { dir: fx.dir, policyObj, okNightlyEnv };
}

test("superman cache publish supports remote ledger upload, source runtimeForm, and CLI clock", async () => {
  const { dir, policyObj, okNightlyEnv } = setupSourceNightlyFixture();
  const args = (receipt: string) => [
    "--policy",
    ".superman-writer/policy.json",
    "--artifacts",
    ".superman-ci/artifacts",
    "--receipt",
    receipt,
  ];
  const okFetch = async () => new Response("", { status: 200 });

  const remoteRes = await runWriter(args(".superman-ci/out.json"), {
    cwd: dir,
    env: okNightlyEnv,
    fetchFn: okFetch,
    now: AUDIT_NOW,
  });
  expect(remoteRes.code, remoteRes.stderr).toBe(0);

  const noCredsRes = await runWriter(args(".superman-ci/out.json"), {
    cwd: dir,
    env: { ...okNightlyEnv, SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: undefined },
    fetchFn: okFetch,
    now: AUDIT_NOW,
  });
  expect(noCredsRes.code).toBe(2);

  policyObj.publishSafetyLedgerRemote = false;
  writeFileSync(join(dir, ".superman-writer/policy.json"), JSON.stringify(policyObj));
  const cliOk = await withStubbedDeno(false, () =>
    runCli(["cache", "publish", ...args(".superman-ci/out.json")], {
      cwd: dir,
      env: okNightlyEnv,
      now: () => AUDIT_NOW().getTime(),
    }),
  );
  expect(cliOk.code, cliOk.stderr).toBe(0);
});

test("superman cache publish fails closed when receipt or signed-ledger output path is a directory", async () => {
  const { dir, policyObj, okNightlyEnv } = setupSourceNightlyFixture();
  policyObj.publishSafetyLedgerRemote = false;
  writeFileSync(join(dir, ".superman-writer/policy.json"), JSON.stringify(policyObj));
  const runAt = (receipt: string) =>
    runWriter(
      ["--policy", ".superman-writer/policy.json", "--artifacts", ".superman-ci/artifacts", "--receipt", receipt],
      { cwd: dir, env: okNightlyEnv, now: AUDIT_NOW },
    );
  mkdirSync(join(dir, ".superman-ci/dir-receipt.json"), { recursive: true });
  expect((await runAt(".superman-ci/dir-receipt.json")).code).toBe(2);
  mkdirSync(join(dir, ".superman-ci/blocked.json.signed-ledger.json"), { recursive: true });
  const blockedRes = await runAt(".superman-ci/blocked.json");
  expect(blockedRes.code).toBe(2);
  expect(blockedRes.receipt).toBeUndefined();
  expect(existsSync(join(dir, ".superman-ci/blocked.json"))).toBe(false);
});

test("superman cache publish rejects bad SHA anchors, records unknown env fallbacks, and validates cacheEntries", async () => {
  const { dir, pushEnv } = makePushWriterWorkspace();
  const payloadPath = join(dir, ".superman-ci/artifacts/gates-linux-x64/writer-payload.json");
  const runPub = (env = pushEnv) =>
    runWriter(
      [
        "--policy",
        ".superman-writer/policy.json",
        "--artifacts",
        ".superman-ci/artifacts",
        "--receipt",
        ".superman-ci/err.json",
      ],
      { cwd: dir, env, fetchFn: async () => new Response("", { status: 200 }), now: AUDIT_NOW },
    );

  expect((await runPub({ ...pushEnv, GITHUB_SHA: `x${"a".repeat(40)}` })).stderr).toContain("40-character hex SHA");
  expect((await runPub({ ...pushEnv, GITHUB_SHA: `${"a".repeat(40)}x` })).stderr).toContain("40-character hex SHA");
  const unsetRes = await runPub({
    ...pushEnv,
    GITHUB_EVENT_NAME: undefined,
    GITHUB_REF: undefined,
    GITHUB_RUN_ID: undefined,
    GITHUB_RUN_ATTEMPT: undefined,
    GITHUB_SHA: undefined,
  });
  expect(unsetRes.code).toBe(1);
  expect(unsetRes.stderr).toContain("unset");
  expect(JSON.parse(readFileSync(join(dir, ".superman-ci/err.json"), "utf8"))).toMatchObject({
    verdict: "fail",
    eventName: "unknown",
    ref: "unknown",
    runId: "unknown",
    attempt: "unknown",
    commitSha: "unknown",
  });
  expect((await runPub({ ...pushEnv, SUPERMAN_PRODUCER_GATES_RESULT: undefined })).stderr).toContain("unset");
  expect(
    (await runPub({ ...pushEnv, GITHUB_EVENT_NAME: "schedule", SUPERMAN_PRODUCER_NIGHTLY_RESULT: undefined })).stderr,
  ).toContain("unset");
  expect((await runPub({ ...pushEnv, SUPERMAN_PROJECT_HOOKS_DISABLED: "0" })).code).toBe(1);
  expect((await runPub({ ...pushEnv, SUPERMAN_SOURCE_EXECUTION: "1" })).code).toBe(1);
  expect((await runPub({ ...pushEnv, SUPERMAN_SOURCE_EXECUTION: undefined })).code).toBe(1);
  writeFileSync(payloadPath, JSON.stringify({ safetyLedgerPayload: "not-obj", cacheEntries: "not-array" }));
  const badTypes = await runPub();
  expect(badTypes.stderr).toContain("safetyLedgerPayload must be a JSON object");
  expect(badTypes.stderr).toContain("cacheEntries must be an array");
});

test("superman cache publish validates cacheEntries sub-objects, rejects untrusted safety overrides, and guards artifactFile", async () => {
  const { dir, pushEnv, commitSha } = makePushWriterWorkspace();
  const payloadPath = join(dir, ".superman-ci/artifacts/gates-linux-x64/writer-payload.json");
  let fetchCalls = 0;
  const runPub = (env = pushEnv) =>
    runWriter(
      [
        "--policy",
        ".superman-writer/policy.json",
        "--artifacts",
        ".superman-ci/artifacts",
        "--receipt",
        ".superman-ci/err.json",
      ],
      {
        cwd: dir,
        env,
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response("", { status: 200 });
        },
        now: AUDIT_NOW,
      },
    );
  const validEntry = makePushCacheEntryPayload(commitSha).cacheEntries[0];
  for (const field of ["entry", "producerReceipt", "producerExecutionIdentity", "producerRuntimeIdentity"]) {
    writeFileSync(payloadPath, JSON.stringify({ cacheEntries: [{ ...validEntry, [field]: null }] }));
    expect((await runPub()).stderr, field).toContain("invalid cacheEntries item");
  }
  for (const untrustedField of [
    { safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] } },
    { lockouts: [] },
    { globalLockoutReason: "" },
  ]) {
    writeFileSync(payloadPath, JSON.stringify({ cacheEntries: [{ ...validEntry, ...untrustedField }] }));
    const res = await runPub();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("untrusted cacheEntries item cannot supply");
  }
  writeFileSync(payloadPath, JSON.stringify({ cacheEntries: [{ ...validEntry, artifactFile: 123 }] }));
  expect((await runPub()).stderr).toContain("artifactFile must be a safe relative path");
  expect(fetchCalls).toBe(0);

  writeFileSync(payloadPath, JSON.stringify({ cacheEntries: [{ ...validEntry, artifactFile: "missing.json" }] }));
  expect((await runPub()).stderr).toContain("missing file");
  writeFileSync(payloadPath, JSON.stringify({ cacheEntries: [{ ...validEntry, artifactFile: undefined }] }));
  expect((await runPub()).code).toBe(0);
  expect(fetchCalls).toBe(1);
  expect((await runPub({ ...pushEnv, SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: undefined })).code).toBe(2);
});

test("superman cache publish enforces trusted policy safetyLedgerEnvelope and rejects missing or quarantined envelopes", async () => {
  const { dir, pushEnv, keys, basePolicy, signedLedger } = makePushWriterWorkspace();
  const policyPath = join(dir, ".superman-writer/policy.json");
  let fetchCalls = 0;
  const runPub = () =>
    runWriter(
      [
        "--policy",
        ".superman-writer/policy.json",
        "--artifacts",
        ".superman-ci/artifacts",
        "--receipt",
        ".superman-ci/err.json",
      ],
      {
        cwd: dir,
        env: pushEnv,
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response("", { status: 200 });
        },
        now: AUDIT_NOW,
      },
    );
  const { safetyLedgerEnvelopePath: _omitted, ...noLedgerPolicy } = basePolicy;
  writeFileSync(policyPath, JSON.stringify(noLedgerPolicy));
  const missingLedger = await runPub();
  expect(missingLedger.code).toBe(1);
  expect(missingLedger.stderr).toContain("requires a trusted safetyLedgerEnvelope");
  expect(fetchCalls).toBe(0);

  const quarantinedLedger = signLedgerFixtureWith(signSafetyLedgerEnvelope, {
    payload: makeSafetyLedgerPayload(sha("a"), {
      repo: "acme/widgets",
      baseBranch: "main",
      state: "quarantined",
      providers: {},
      providerQuarantines: [],
      cacheQuarantines: ["G3"],
    }),
    privateKeyPem: keys.privateKeyPem,
    publicKeyPem: keys.publicKeyPem,
    signedAt: "2026-12-16T10:00:00.000Z",
  });
  writeFileSync(policyPath, JSON.stringify({ ...noLedgerPolicy, safetyLedgerEnvelope: quarantinedLedger.envelope }));
  expect((await runPub()).code).toBe(1);
  expect(fetchCalls).toBe(0);

  writeFileSync(policyPath, JSON.stringify({ ...noLedgerPolicy, safetyLedgerEnvelope: signedLedger.envelope }));
  expect((await runPub()).code).toBe(0);
  expect(fetchCalls).toBe(1);
});

test("superman cache publish rejects ambiguous or invalid ledger envelopes", async () => {
  const { dir, pushEnv, basePolicy, signedLedger } = makePushWriterWorkspace();
  const policyPath = join(dir, ".superman-writer/policy.json");
  let fetchCalls = 0;
  const runPub = () =>
    runWriter(
      [
        "--policy",
        ".superman-writer/policy.json",
        "--artifacts",
        ".superman-ci/artifacts",
        "--receipt",
        ".superman-ci/err.json",
      ],
      {
        cwd: dir,
        env: pushEnv,
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response("", { status: 200 });
        },
        now: AUDIT_NOW,
      },
    );
  const badPol = (patch: Record<string, unknown>) =>
    writeFileSync(policyPath, JSON.stringify({ ...basePolicy, ...patch }));
  badPol({ safetyLedgerEnvelope: signedLedger.envelope });
  expect((await runPub()).stderr).toContain("cannot specify both");
  badPol({ config: { ...basePolicy.config, publicKey: "" } });
  expect((await runPub()).stderr).toContain("publicKey is required");
  writeFileSync(join(dir, ".superman-writer/bad-ledger.json"), "{bad");
  badPol({ safetyLedgerEnvelopePath: ".superman-writer/bad-ledger.json" });
  expect((await runPub()).stderr).toContain("not valid JSON");
  writeFileSync(join(dir, ".superman-writer/proto-ledger.json"), '{"__proto__":{"a":1}}');
  badPol({ safetyLedgerEnvelopePath: ".superman-writer/proto-ledger.json" });
  expect((await runPub()).stderr).toContain("disallowed keys");

  badPol({});
  expect(fetchCalls).toBe(0);
});

test("superman cache publish rejects mixed cacheEntries alongside non-on or unpublished safetyLedgerPayload", async () => {
  const { dir, pushEnv, commitSha } = makePushWriterWorkspace();
  const payloadPath = join(dir, ".superman-ci/artifacts/gates-linux-x64/writer-payload.json");
  let fetchCalls = 0;
  const runPub = () =>
    runWriter(
      [
        "--policy",
        ".superman-writer/policy.json",
        "--artifacts",
        ".superman-ci/artifacts",
        "--receipt",
        ".superman-ci/err.json",
      ],
      {
        cwd: dir,
        env: pushEnv,
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response("", { status: 200 });
        },
        now: AUDIT_NOW,
      },
    );
  const quarPayload = makeSafetyLedgerPayload(sha("a"), {
    repo: "acme/widgets",
    baseBranch: "main",
    state: "quarantined",
    providers: {},
    providerQuarantines: ["ts"],
  });
  const entry = makePushCacheEntryPayload(commitSha).cacheEntries[0];
  for (const payload of [
    {
      producerReceipt: makeNightlyProducerReceipt("900", 1, commitSha),
      safetyLedgerPayload: quarPayload,
      cacheEntries: [entry],
    },
    {
      producerReceipt: makeNightlyProducerReceipt("900", 1, commitSha),
      safetyLedgerPayload: { ...quarPayload, state: "on", providerQuarantines: [] },
      cacheEntries: [entry],
    },
    { safetyLedgerPayload: "bad", cacheEntries: [entry] },
  ]) {
    writeFileSync(payloadPath, JSON.stringify(payload));
    expect((await runPub()).stderr).toContain("non-on or unpublished safetyLedgerPayload");
  }
  expect(fetchCalls).toBe(0);
});

test("superman cache publish validates optional policy trust-anchor field types and lockoutsPath confinement", async () => {
  const { dir, pushEnv, basePolicy } = makePushWriterWorkspace();
  const policyPath = join(dir, ".superman-writer/policy.json");
  const runPub = () =>
    runWriter(
      [
        "--policy",
        ".superman-writer/policy.json",
        "--artifacts",
        ".superman-ci/artifacts",
        "--receipt",
        ".superman-ci/err.json",
      ],
      { cwd: dir, env: pushEnv, fetchFn: async () => new Response("", { status: 200 }), now: AUDIT_NOW },
    );
  for (const [patch, expected] of [
    [{ policyHash: "" }, "writer policy policyHash must be a non-empty string"],
    [{ latestTrustedAudit: "bad" }, "latestTrustedAudit"],
    [{ globalLockoutReason: 42 }, "globalLockoutReason"],
    [{ lockoutsPath: ".superman-ci/artifacts/lockouts.json" }, "lockoutsPath"],
  ] as [Record<string, unknown>, string][]) {
    writeFileSync(policyPath, JSON.stringify({ ...basePolicy, ...patch }));
    const res = await runPub();
    expect(res.code, expected).toBe(2);
    expect(res.stderr, expected).toContain(expected);
  }
  mkdirSync(join(dir, ".superman-writer/lockouts-dir"), { recursive: true });
  writeFileSync(policyPath, JSON.stringify({ ...basePolicy, lockoutsPath: ".superman-writer/lockouts-dir" }));
  expect((await runPub()).stderr).toContain("not a regular file");
  symlinkSync(join(dir, ".superman-writer/policy.json"), join(dir, ".superman-writer/lockouts-link.json"));
  writeFileSync(policyPath, JSON.stringify({ ...basePolicy, lockoutsPath: ".superman-writer/lockouts-link.json" }));
  expect((await runPub()).stderr).toContain("symlink");
});

test("superman cache publish enforces trusted lockoutsPath, globalLockoutReason, and outside-artifacts policy paths", async () => {
  const { dir, pushEnv, basePolicy } = makePushWriterWorkspace();
  const policyPath = join(dir, ".superman-writer/policy.json");
  let fetchCalls = 0;
  const runPub = () =>
    runWriter(
      [
        "--policy",
        ".superman-writer/policy.json",
        "--artifacts",
        ".superman-ci/artifacts",
        "--receipt",
        ".superman-ci/err.json",
      ],
      {
        cwd: dir,
        env: pushEnv,
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response("", { status: 200 });
        },
        now: AUDIT_NOW,
      },
    );
  const lockoutsRel = ".superman-writer/lockouts.json";
  recordConfirmedStalePass(join(dir, lockoutsRel), {
    gate: "G3",
    inputModelHash: "sha256-old",
    key: sha("1"),
    detectedAt: "2026-12-16T10:00:00.000Z",
    reason: "stale pass lockout",
  });
  writeFileSync(policyPath, JSON.stringify({ ...basePolicy, lockoutsPath: lockoutsRel }));
  expect((await runPub()).code).toBe(1);
  expect(fetchCalls).toBe(0);

  writeFileSync(policyPath, JSON.stringify({ ...basePolicy, lockoutsPath: ".superman-writer/absent-lockouts.json" }));
  expect((await runPub()).code).toBe(0);
  expect(fetchCalls).toBe(1);

  writeFileSync(join(dir, ".superman-writer/corrupt-lockouts.json"), "{bad");
  writeFileSync(policyPath, JSON.stringify({ ...basePolicy, lockoutsPath: ".superman-writer/corrupt-lockouts.json" }));
  fetchCalls = 0;
  expect((await runPub()).code).toBe(1);
  expect(fetchCalls).toBe(0);

  writeFileSync(policyPath, JSON.stringify({ ...basePolicy, globalLockoutReason: "maintenance lockout" }));
  expect((await runPub()).code).toBe(1);
  expect(fetchCalls).toBe(0);

  writeFileSync(
    policyPath,
    JSON.stringify({ ...basePolicy, safetyLedgerEnvelopePath: ".superman-ci/artifacts/evil-ledger.json" }),
  );
  expect((await runPub()).code).toBe(2);
});

test("superman cache publish rejects dot and trailing-slash args and pre-validates output paths before remote PUTs", async () => {
  const { dir, pushEnv } = makePushWriterWorkspace();
  for (const badArgs of [
    ["--policy", ".", "--artifacts", ".superman-ci/artifacts", "--receipt", ".superman-ci/r.json"],
    ["--policy", ".superman-writer/", "--artifacts", ".superman-ci/artifacts", "--receipt", ".superman-ci/r.json"],
    ["--policy", ".superman-writer/policy.json", "--artifacts", ".", "--receipt", ".superman-ci/r.json"],
    ["--policy", ".superman-writer/policy.json", "--artifacts", ".superman-ci/artifacts", "--receipt", "."],
    ["--policy", ".superman-writer/policy.json", "--artifacts", ".superman-ci/artifacts", "--receipt", "out/"],
  ]) {
    const res = await runWriter(badArgs, { cwd: dir, env: pushEnv, now: AUDIT_NOW });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("usage: superman cache publish");
  }

  let putCalls = 0;
  const runAt = (artifacts: string, receipt: string) =>
    runWriter(["--policy", ".superman-writer/policy.json", "--artifacts", artifacts, "--receipt", receipt], {
      cwd: dir,
      env: pushEnv,
      fetchFn: async () => {
        putCalls += 1;
        return new Response("", { status: 200 });
      },
      now: AUDIT_NOW,
    });
  mkdirSync(join(dir, ".superman-ci/dir-receipt.json"), { recursive: true });
  expect((await runAt(".superman-ci/artifacts", ".superman-ci/dir-receipt.json")).code).toBe(2);
  expect(putCalls).toBe(0);
  expect((await runAt(".superman-ci/artifacts/", ".superman-ci/trailing-ok.json")).code).toBe(0);
  mkdirSync(join(dir, ".superman-ci/no-ledger.json.signed-ledger.json"), { recursive: true });
  expect((await runAt(".superman-ci/artifacts", ".superman-ci/no-ledger.json")).code).toBe(0);
});

test("superman cache publish only pre-validates signed-ledger output when publishing ledger locally", async () => {
  const { dir, okNightlyEnv } = setupSourceNightlyFixture();
  let puts = 0;
  mkdirSync(join(dir, ".superman-ci/remote-ok.json.signed-ledger.json"), { recursive: true });
  const remoteRes = await runWriter(
    [
      "--policy",
      ".superman-writer/policy.json",
      "--artifacts",
      ".superman-ci/artifacts",
      "--receipt",
      ".superman-ci/remote-ok.json",
    ],
    {
      cwd: dir,
      env: okNightlyEnv,
      fetchFn: async () => {
        puts += 1;
        return new Response("", { status: 200 });
      },
      now: AUDIT_NOW,
    },
  );
  expect(remoteRes.code).toBe(0);
  expect(puts).toBe(1);
});

test("superman cache publish checks exact 1MB policy boundary, remote 500 errors, and missing artifacts dir", async () => {
  const { dir, okNightlyEnv } = setupSourceNightlyFixture();
  const basePolicyText = readFileSync(join(dir, ".superman-writer/policy.json"), "utf8");
  writeFileSync(
    join(dir, ".superman-writer/exact-1mb.json"),
    `${basePolicyText}${" ".repeat(1_048_576 - Buffer.byteLength(basePolicyText, "utf8"))}`,
  );
  const args = (p: string, a: string, r: string) => ["--policy", p, "--artifacts", a, "--receipt", r];
  const exactRes = await runWriter(
    args(".superman-writer/exact-1mb.json", ".superman-ci/artifacts", ".superman-ci/exact.json"),
    { cwd: dir, env: okNightlyEnv, fetchFn: async () => new Response("", { status: 200 }), now: AUDIT_NOW },
  );
  expect(exactRes.code, exactRes.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, ".superman-ci/exact.json"), "utf8")).signedLedgerPath).toBeUndefined();

  const err500 = await runWriter(
    args(".superman-writer/policy.json", ".superman-ci/artifacts", ".superman-ci/err500.json"),
    { cwd: dir, env: okNightlyEnv, fetchFn: async () => new Response("boom", { status: 500 }), now: AUDIT_NOW },
  );
  expect(err500.code).toBe(2);

  const missingDir = await runWriter(
    args(".superman-writer/policy.json", ".superman-ci/missing-dir", ".superman-ci/o.json"),
    { cwd: dir, env: okNightlyEnv, now: AUDIT_NOW },
  );
  expect(missingDir.code).toBe(2);
});

test("superman cache publish rejects symlinked artifacts/output dirs and skips stray files or symlinked subdirs", async () => {
  const { dir, okNightlyEnv } = setupSourceNightlyFixture();
  const args = (p: string, a: string, r: string) => ["--policy", p, "--artifacts", a, "--receipt", r];

  symlinkSync(join(dir, ".superman-ci/artifacts"), join(dir, ".superman-ci/sym-artifacts"));
  const symArtifacts = await runWriter(
    args(".superman-writer/policy.json", ".superman-ci/sym-artifacts", ".superman-ci/o.json"),
    { cwd: dir, env: okNightlyEnv, now: AUDIT_NOW },
  );
  expect(symArtifacts.stderr).toContain("symlink");

  symlinkSync(join(dir, ".superman-writer"), join(dir, ".superman-ci/sym-out"));
  const symOut = await runWriter(
    args(".superman-writer/policy.json", ".superman-ci/artifacts", ".superman-ci/sym-out/r.json"),
    { cwd: dir, env: okNightlyEnv, fetchFn: async () => new Response("", { status: 200 }), now: AUDIT_NOW },
  );
  expect(symOut.code).toBe(2);

  const subFx = makeWriterFixture({ nestedSubdir: true });
  writeFileSync(join(subFx.artifactsDir, "stray.txt"), "note");
  symlinkSync(subFx.payloadDir, join(subFx.artifactsDir, "symlink-sub"));
  const subOk = await runWriter(
    args(".superman-writer/policy.json", ".superman-ci/artifacts", ".superman-ci/sub.json"),
    { cwd: subFx.dir, env: subFx.writerEnv, now: AUDIT_NOW },
  );
  expect(subOk.code).toBe(0);
});

test("superman cache publish validates nested policy and cacheEntries object shapes without uncaught throws", async () => {
  const { dir, pushEnv, commitSha, basePolicy } = makePushWriterWorkspace();
  const policyPath = join(dir, ".superman-writer/policy.json");
  const payloadPath = join(dir, ".superman-ci/artifacts/gates-linux-x64/writer-payload.json");
  const args = [
    "--policy",
    ".superman-writer/policy.json",
    "--artifacts",
    ".superman-ci/artifacts",
    "--receipt",
    ".superman-ci/shape.json",
  ];
  const runPub = () =>
    runWriter(args, {
      cwd: dir,
      env: pushEnv,
      fetchFn: async () => new Response("", { status: 200 }),
      now: AUDIT_NOW,
    });

  for (const field of ["approvedProfiles", "approvedRuntimes"] as const) {
    writeFileSync(policyPath, JSON.stringify({ ...basePolicy, [field]: [null] }));
    expect((await runPub()).code, field).toBe(2);
  }
  writeFileSync(policyPath, JSON.stringify(basePolicy));

  const baseEntry = makePushCacheEntryPayload(commitSha).cacheEntries[0];
  for (const [label, execPatch] of [
    ["missing hostCharacteristics", {}],
    ["null hostCharacteristics", { ...baseEntry.producerExecutionIdentity, hostCharacteristics: null }],
    ["null imageIdentity", { ...baseEntry.producerExecutionIdentity, imageIdentity: null }],
  ] as [string, Record<string, unknown>][]) {
    writeFileSync(
      payloadPath,
      JSON.stringify({ cacheEntries: [{ ...baseEntry, producerExecutionIdentity: execPatch }] }),
    );
    const res = await runPub();
    expect(res.code, label).toBe(1);
    expect(res.receipt, label).toBeDefined();
    expect(JSON.parse(readFileSync(res.receipt as string, "utf8")).verdict, label).toBe("fail");
  }
});

test("superman cache publish handles multi-platform subdir payloads and records observed runtime separately from policy", async () => {
  const { dir, pushEnv, commitSha } = makePushWriterWorkspace();
  const leg2Dir = join(dir, ".superman-ci", "artifacts", "gates-macos-arm64");
  mkdirSync(leg2Dir, { recursive: true });
  writeFileSync(join(leg2Dir, "g3-knip.json"), '{"gate":"G3","leg":"macos"}\n');
  const entry2 = makePushCacheEntryPayload(commitSha).cacheEntries[0];
  entry2.entry.key = sha("2");
  entry2.entry.innerKeyDigest = sha("2");
  writeFileSync(join(leg2Dir, "writer-payload.json"), JSON.stringify({ cacheEntries: [entry2] }));

  const args = [
    "--policy",
    ".superman-writer/policy.json",
    "--artifacts",
    ".superman-ci/artifacts",
    "--receipt",
    ".superman-ci/multi.json",
  ];
  const putUrls: string[] = [];
  const multiRes = await runWriter(args, {
    cwd: dir,
    env: pushEnv,
    fetchFn: async (url: string) => {
      putUrls.push(url);
      return new Response("", { status: 200 });
    },
    now: AUDIT_NOW,
    runtimeProbe: () => ({ engine: "deno", version: DENO_VERSION, form: "compiled" }),
  });
  expect(multiRes.code, multiRes.stderr).toBe(0);
  expect(putUrls).toHaveLength(2);
  const multiRec = JSON.parse(readFileSync(multiRes.receipt as string, "utf8")) as {
    artifactDigests: string[];
    expectedWriterRuntime: { form: string; denoVersion: string };
    writerRuntime: { engine: string; version: string; form: string; envForm: string };
  };
  expect(multiRec.artifactDigests).toHaveLength(2);
  expect(multiRec.expectedWriterRuntime).toEqual({ form: "compiled", denoVersion: DENO_VERSION });
  expect(multiRec.writerRuntime).toMatchObject({ engine: "deno", version: DENO_VERSION, form: "compiled" });
});

test("superman cache publish rejects mismatched runtime, missing policyHash, and inactive forwarded providers", async () => {
  const { dir, pushEnv, basePolicy } = makePushWriterWorkspace();
  const args = [
    "--policy",
    ".superman-writer/policy.json",
    "--artifacts",
    ".superman-ci/artifacts",
    "--receipt",
    ".superman-ci/multi.json",
  ];
  const mismatchRes = await runWriter(args, {
    cwd: dir,
    env: { ...pushEnv, SUPERMAN_RUNTIME_FORM: undefined },
    now: AUDIT_NOW,
    runtimeProbe: () => ({ engine: "deno", version: "1.0.0", form: "source" }),
  });
  expect(mismatchRes.code).toBe(1);
  expect(mismatchRes.stderr).toContain("observed deno runtimeForm mismatch");
  const mismatchRec = JSON.parse(readFileSync(mismatchRes.receipt as string, "utf8")) as {
    writerRuntime: { engine: string; version: string; form: string; envForm: string };
  };
  expect(mismatchRec.writerRuntime).toMatchObject({
    engine: "deno",
    version: "1.0.0",
    form: "source",
    envForm: "unknown",
  });

  const policyPath = join(dir, ".superman-writer/policy.json");
  const { policyHash: _dropped, ...noHashPolicy } = basePolicy;
  writeFileSync(policyPath, JSON.stringify(noHashPolicy));
  expect((await runWriter(args, { cwd: dir, env: pushEnv, now: AUDIT_NOW })).stderr).toContain(
    "policyHash must be a valid sha256 digest",
  );

  writeFileSync(policyPath, JSON.stringify({ ...basePolicy, activeProviders: ["ts"] }));
  expect((await runWriter(args, { cwd: dir, env: pushEnv, now: AUDIT_NOW })).stderr).toContain(
    "provider ts is not active",
  );
});

test("ciProfileErrors and ciTemplate handle case-folding, label trimming, macos writer, single restricted runner, and jobLocalTools errors", () => {
  const caseFold = fullWriterProfile();
  caseFold.profiles = (caseFold.profiles as Record<string, unknown>[]).map((row) => ({
    ...row,
    runnerGroup: "acme-org/ss",
    runsOn: ["self-hosted", "ss"],
  }));
  (caseFold.cacheWriter as Record<string, unknown>).runnerGroup = "acme-org/ß";
  (caseFold.cacheWriter as Record<string, unknown>).runsOn = ["self-hosted", "ß"];
  expect(ciProfileErrors(caseFold, LOCK_TOOLS)).toEqual([]);

  const trimmedLabel = fullWriterProfile();
  (trimmedLabel.cacheWriter as Record<string, unknown>).runsOn = ["self-hosted", " Linux ", "X64", "acme-org"];
  expect(ciProfileErrors(trimmedLabel, LOCK_TOOLS).join("\n")).toContain("cacheWriter: route must be isolated");

  const undefRoutes = fullWriterProfile();
  delete (undefRoutes.profiles as Record<string, unknown>[])[0].runnerGroup;
  delete (undefRoutes.cacheWriter as Record<string, unknown>).runnerGroup;
  delete undefRoutes.wikiLint;
  expect(ciProfileErrors(undefRoutes, LOCK_TOOLS).join("\n")).not.toContain("route must be isolated");

  const macWriter = fullWriterProfile();
  (macWriter.cacheWriter as Record<string, unknown>).os = "macos";
  (macWriter.cacheWriter as Record<string, unknown>).arch = "arm64";
  expect(ciTemplate(macWriter as unknown as CiProfile)).toContain("  cache-writer:");

  const writerOnly = fullWriterProfile();
  delete writerOnly.wikiLint;
  delete (writerOnly.profiles as Record<string, unknown>[])[0].runnerGroup;
  expect(() => ciTemplate(writerOnly as unknown as CiProfile)).toThrow("runnerGroup");

  const wikiOnly = fullWriterProfile();
  delete wikiOnly.cacheWriter;
  delete (wikiOnly.profiles as Record<string, unknown>[])[0].runnerGroup;
  expect(() => ciTemplate(wikiOnly as unknown as CiProfile)).toThrow("runnerGroup");

  const noRestricted = fullWriterProfile();
  delete noRestricted.cacheWriter;
  delete noRestricted.wikiLint;
  (noRestricted.profiles as Record<string, unknown>[])[0].runnerGroup = expr("github.ref");
  expect(() => ciTemplate(noRestricted as unknown as CiProfile)).toThrow("invalid runnerGroup");

  const badTools = fullWriterProfile();
  badTools.jobLocalTools = [
    { name: "trivy", version: "", sha256: "e".repeat(64), destDir: `${expr("runner.temp")}/tools/trivy` },
    { name: "biome", version: "1.0;evil", sha256: "e".repeat(64), destDir: `${expr("runner.temp")}/tools/biome` },
    { version: "1.0.0", sha256: "e".repeat(64), destDir: `${expr("runner.temp")}/tools/other` },
  ];
  const toolErrs = ciProfileErrors(badTools, LOCK_TOOLS).join("\n");
  expect(toolErrs).toContain("trivy: version is required");
  expect(toolErrs).toContain("biome: version contains disallowed characters");
  expect(toolErrs).toContain("tool name is required");
  expect(toolErrs).not.toContain("is not the reviewed");
  expect(toolErrs).not.toContain("has no reviewed pin");
});

test("superman cache publish probes ambient Deno runtime form and rejects observed deno version mismatch", async () => {
  const { dir, pushEnv } = makePushWriterWorkspace();
  const args = [
    "--policy",
    ".superman-writer/policy.json",
    "--artifacts",
    ".superman-ci/artifacts",
    "--receipt",
    ".superman-ci/probe.json",
  ];
  const previous = Reflect.get(globalThis, "Deno");
  try {
    Reflect.set(globalThis, "Deno", { version: { deno: DENO_VERSION }, build: { standalone: true } });
    const compiledRes = await runCachePublishCommand(args, {
      cwd: dir,
      env: pushEnv,
      fetchFn: async (_url: string) => new Response("", { status: 200 }),
      now: AUDIT_NOW,
    });
    expect(compiledRes.code, compiledRes.stderr).toBe(0);
    expect(JSON.parse(readFileSync(compiledRes.receipt as string, "utf8")).writerRuntime).toMatchObject({
      engine: "deno",
      version: DENO_VERSION,
      form: "compiled",
    });

    Reflect.set(globalThis, "Deno", { version: { deno: DENO_VERSION }, build: { standalone: false } });
    const sourceRes = await runCachePublishCommand(args, {
      cwd: dir,
      env: pushEnv,
      fetchFn: async (_url: string) => new Response("", { status: 200 }),
      now: AUDIT_NOW,
    });
    expect(sourceRes.code).toBe(1);
    expect(sourceRes.stderr).toContain("observed deno runtimeForm mismatch: expected compiled, got source");
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, "Deno");
    else Reflect.set(globalThis, "Deno", previous);
  }

  const versionMismatch = await runWriter(args, {
    cwd: dir,
    env: pushEnv,
    now: AUDIT_NOW,
    runtimeProbe: () => ({ engine: "deno", version: "1.0.0", form: "compiled" }),
  });
  expect(versionMismatch.code).toBe(1);
  expect(versionMismatch.stderr).toContain("observed deno version mismatch");
});

const OPTIONAL_LEDGER_POLICY_INVALID_CASES: [Record<string, unknown>, string][] = [
  [{ missResetAt: "" }, "missResetAt must be a non-empty string or null"],
  [{ cacheResetAt: 123 }, "cacheResetAt must be a non-empty string or null"],
  [{ activeProviders: "ts" }, "activeProviders must be an array of non-empty strings"],
  [{ activeProviders: ["ts", ""] }, "activeProviders must be an array of non-empty strings"],
  [{ expectedRuntime: "bad" }, "expectedRuntime must be an object"],
  [{ expectedExecution: "bad" }, "expectedExecution must be an object"],
  [{ maxAgeHours: "24" }, "maxAgeHours must be a positive number"],
  [{ maxAgeHours: 0 }, "maxAgeHours must be a positive number"],
  [{ maxAgeHours: -1 }, "maxAgeHours must be a positive number"],
];

function writerArgs(receipt: string, policy = ".superman-writer/policy.json", artifacts = ".superman-ci/artifacts") {
  return ["--policy", policy, "--artifacts", artifacts, "--receipt", receipt];
}

test("superman cache publish validates optional ledger binding fields, mixed approved arrays, equal policy/artifacts path, and missing ledger file", async () => {
  const { dir, pushEnv, basePolicy } = makePushWriterWorkspace();
  const policyPath = join(dir, ".superman-writer/policy.json");
  const runPub = () =>
    runWriter(writerArgs(".superman-ci/opt.json"), {
      cwd: dir,
      env: pushEnv,
      fetchFn: async (_url: string) => new Response("", { status: 200 }),
      now: AUDIT_NOW,
    });

  for (const [patch, expected] of OPTIONAL_LEDGER_POLICY_INVALID_CASES) {
    writeFileSync(policyPath, JSON.stringify({ ...basePolicy, ...patch }));
    const res = await runPub();
    expect(res.code, expected).toBe(2);
    expect(res.stderr, expected).toContain(expected);
  }
  for (const field of ["approvedProfiles", "approvedRuntimes"] as const) {
    writeFileSync(policyPath, JSON.stringify({ ...basePolicy, [field]: [basePolicy[field][0], null] }));
    expect((await runPub()).code, field).toBe(2);
  }
  writeFileSync(
    policyPath,
    JSON.stringify({
      ...basePolicy,
      missResetAt: null,
      cacheResetAt: "2026-12-01T00:00:00.000Z",
      expectedRuntime: {},
      expectedExecution: {},
      maxAgeHours: 24,
    }),
  );
  expect((await runPub()).code).not.toBe(2);

  writeFileSync(
    policyPath,
    JSON.stringify({ ...basePolicy, safetyLedgerEnvelopePath: ".superman-writer/absent.json" }),
  );
  const missingLedger = await runPub();
  expect(missingLedger.code).toBe(1);
  expect(missingLedger.stderr).toContain("missing file");

  const samePath = await runWriter(
    writerArgs(".superman-ci/eq.json", ".superman-ci/artifacts", ".superman-ci/artifacts"),
    { cwd: dir, env: pushEnv, now: AUDIT_NOW },
  );
  expect(samePath.code).toBe(2);
  expect(samePath.stderr).toContain("outside the untrusted artifacts directory");
});

test("superman cache publish handles ENOTDIR, ENAMETOOLONG, non-dir artifacts, and empty lockouts", async () => {
  const { dir, pushEnv, basePolicy } = makePushWriterWorkspace();
  const policyPath = join(dir, ".superman-writer/policy.json");
  const runWith = (policy: string, artifacts: string, receipt: string) =>
    runWriter(writerArgs(receipt, policy, artifacts), {
      cwd: dir,
      env: pushEnv,
      fetchFn: async (_url: string) => new Response("", { status: 200 }),
      now: AUDIT_NOW,
    });

  expect((await runWith(`${"a".repeat(300)}.json`, ".superman-ci/artifacts", ".superman-ci/o.json")).stderr).toContain(
    "cannot inspect path",
  );
  expect(
    (await runWith(".superman-writer/policy.json", ".superman-ci/artifacts", ".superman-writer/policy.json/out.json"))
      .stderr,
  ).toContain("cannot inspect output path");

  writeFileSync(join(dir, ".superman-ci/not-a-dir.txt"), "x");
  expect(
    (await runWith(".superman-writer/policy.json", ".superman-ci/not-a-dir.txt", ".superman-ci/o.json")).stderr,
  ).toContain("cannot read artifacts directory");

  writeFileSync(
    policyPath,
    JSON.stringify({ ...basePolicy, lockoutsPath: ".superman-writer/policy.json/lockouts.json" }),
  );
  expect(
    (await runWith(".superman-writer/policy.json", ".superman-ci/artifacts", ".superman-ci/o.json")).stderr,
  ).toContain("cannot inspect lockoutsPath");
  writeFileSync(join(dir, ".superman-writer/empty-lockouts.json"), JSON.stringify({ version: 1, lockouts: [] }));
  writeFileSync(policyPath, JSON.stringify({ ...basePolicy, lockoutsPath: ".superman-writer/empty-lockouts.json" }));
  expect((await runWith(".superman-writer/policy.json", ".superman-ci/artifacts", ".superman-ci/o.json")).code).toBe(0);
});

test("superman cache publish handles unreadable policy and read-only receipt files", async () => {
  const { dir, pushEnv, basePolicy } = makePushWriterWorkspace();
  const runWith = (policy: string, receipt: string) =>
    runWriter(writerArgs(receipt, policy), {
      cwd: dir,
      env: pushEnv,
      fetchFn: async (_url: string) => new Response("", { status: 200 }),
      now: AUDIT_NOW,
    });

  const unreadablePol = join(dir, ".superman-writer/unreadable.json");
  writeFileSync(unreadablePol, JSON.stringify(basePolicy));
  chmodSync(unreadablePol, 0o000);
  try {
    expect((await runWith(".superman-writer/unreadable.json", ".superman-ci/o.json")).stderr).toContain(
      "cannot read file",
    );
  } finally {
    chmodSync(unreadablePol, 0o644);
  }

  const roReceipt = join(dir, ".superman-ci/ro-receipt.json");
  writeFileSync(roReceipt, "{}");
  chmodSync(roReceipt, 0o444);
  try {
    const roRes = await runWith(".superman-writer/policy.json", ".superman-ci/ro-receipt.json");
    expect(roRes.code).toBe(2);
    expect(roRes.stderr).toContain("cannot write output file");
  } finally {
    chmodSync(roReceipt, 0o644);
  }
});

test("superman cache publish handles read-only signed-ledger output without reporting ledger published", async () => {
  const { dir, policyObj, okNightlyEnv } = setupSourceNightlyFixture();
  policyObj.publishSafetyLedgerRemote = false;
  writeFileSync(join(dir, ".superman-writer/policy.json"), JSON.stringify(policyObj));
  const roLedger = join(dir, ".superman-ci/ro-led.json.signed-ledger.json");
  writeFileSync(roLedger, "{}");
  chmodSync(roLedger, 0o444);
  try {
    const res = await runWriter(writerArgs(".superman-ci/ro-led.json"), {
      cwd: dir,
      env: okNightlyEnv,
      now: AUDIT_NOW,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cannot write output file");
    const rec = JSON.parse(readFileSync(res.receipt as string, "utf8")) as Record<string, unknown>;
    expect(rec.safetyLedgerPublished).toBe(false);
    expect(rec.signedLedgerPath).toBeUndefined();
  } finally {
    chmodSync(roLedger, 0o644);
  }
});

test("superman cache publish skips dir-named payload files, sorts subdir digests deterministically, and rejects unsafe subdir names", async () => {
  const pushFx = makePushWriterWorkspace();
  const artifactsRoot = join(pushFx.dir, ".superman-ci/artifacts");
  rmSync(join(artifactsRoot, "gates-linux-x64"), { recursive: true, force: true });
  mkdirSync(join(artifactsRoot, "dir-payload", "writer-payload.json"), { recursive: true });
  const subHi = join(artifactsRoot, "sub-\uFF21");
  const subLo = join(artifactsRoot, "sub-\u{10400}");
  mkdirSync(subHi, { recursive: true });
  mkdirSync(subLo, { recursive: true });
  const entryLo = makePushCacheEntryPayload(pushFx.commitSha).cacheEntries[0];
  const entryHi = { ...makePushCacheEntryPayload(pushFx.commitSha).cacheEntries[0] };
  entryHi.entry = { ...entryHi.entry, key: sha("2"), innerKeyDigest: sha("2") };
  const bytesLo = Buffer.from('{"gate":"G3","sub":"lo"}\n', "utf8");
  const bytesHi = Buffer.from('{"gate":"G3","sub":"hi"}\n', "utf8");
  writeFileSync(join(subLo, "g3-knip.json"), bytesLo);
  writeFileSync(join(subHi, "g3-knip.json"), bytesHi);
  writeFileSync(
    join(subLo, "writer-payload.json"),
    JSON.stringify({ artifactFile: "g3-knip.json", cacheEntries: [entryLo] }),
  );
  writeFileSync(
    join(subHi, "writer-payload.json"),
    JSON.stringify({ artifactFile: "g3-knip.json", cacheEntries: [entryHi] }),
  );
  const sortedRes = await runWriter(writerArgs(".superman-ci/sorted.json"), {
    cwd: pushFx.dir,
    env: pushFx.pushEnv,
    fetchFn: async (_url: string) => new Response("", { status: 200 }),
    now: AUDIT_NOW,
  });
  expect(sortedRes.code, sortedRes.stderr).toBe(0);
  const digestLo = `sha256-${createHash("sha256").update(bytesLo).digest("hex")}`;
  const digestHi = `sha256-${createHash("sha256").update(bytesHi).digest("hex")}`;
  const expectedCombined = `sha256-${createHash("sha256").update(`${digestLo}\n${digestHi}`, "utf8").digest("hex")}`;
  const sortedRec = JSON.parse(readFileSync(sortedRes.receipt as string, "utf8")) as {
    artifactDigest: string;
    artifactDigests: string[];
  };
  expect(sortedRec.artifactDigests).toEqual([digestLo, digestHi]);
  expect(sortedRec.artifactDigest).toBe(expectedCombined);

  mkdirSync(join(artifactsRoot, " bad "), { recursive: true });
  writeFileSync(join(artifactsRoot, " bad ", "writer-payload.json"), "{}");
  const unsafeSub = await runWriter(writerArgs(".superman-ci/unsafe.json"), {
    cwd: pushFx.dir,
    env: pushFx.pushEnv,
    now: AUDIT_NOW,
  });
  expect(unsafeSub.code).toBe(2);
  expect(unsafeSub.stderr).toContain("unsafe path");
});

function makePushInlineLedger(commitSha: string, artifactDigest: string, state: "on" | "quarantined") {
  const base = makeSafetyLedgerPayload(sha("a"));
  return makeSafetyLedgerPayload(sha("a"), {
    repo: "acme/widgets",
    baseBranch: "main",
    state,
    providers: {},
    providerQuarantines: state === "on" ? [] : ["ts"],
    cacheQuarantines: [],
    audit: {
      workflow: ".github/workflows/superman.yml",
      runId: "900",
      attempt: 1,
      runNumber: 50,
      commitSha,
      completedAt: "2026-12-16T10:00:00.000Z",
      artifactDigest,
    },
    executionBinding: { ...base.executionBinding, profileId: "linux-x64-ci", profilePolicyHash: sha("b") },
    runtimeIdentity: { ...base.runtimeIdentity, hostExecutableDigest: sha("d") },
  });
}

test("superman cache publish publishes cacheEntries with inline push on-ledger and rejects inline quarantined-ledger", async () => {
  const { dir, pushEnv, commitSha } = makePushWriterWorkspace();
  const payloadDir = join(dir, ".superman-ci/artifacts/gates-linux-x64");
  const payloadPath = join(payloadDir, "writer-payload.json");
  const entry = makePushCacheEntryPayload(commitSha).cacheEntries[0];
  const artifactDigest = `sha256-${createHash("sha256")
    .update(readFileSync(join(payloadDir, "g3-knip.json")))
    .digest("hex")}`;
  const writeInline = (state: "on" | "quarantined") =>
    writeFileSync(
      payloadPath,
      JSON.stringify({
        artifactFile: "g3-knip.json",
        producerReceipt: makePushProducerReceipt(commitSha),
        safetyLedgerPayload: makePushInlineLedger(commitSha, artifactDigest, state),
        cacheEntries: [entry],
      }),
    );

  writeInline("on");
  const onRes = await runWriter(writerArgs(".superman-ci/inline.json"), {
    cwd: dir,
    env: { ...pushEnv, SUPERMAN_PRODUCER_NIGHTLY_RESULT: "failure" },
    fetchFn: async (_url: string) => new Response("", { status: 200 }),
    now: AUDIT_NOW,
  });
  expect(onRes.code, onRes.stderr).toBe(0);
  const onRec = JSON.parse(readFileSync(onRes.receipt as string, "utf8")) as Record<string, unknown>;
  expect(onRec).toMatchObject({ safetyLedgerPublished: true, cacheEntriesPublished: 1, artifactDigest });
  expect(onRec.artifactDigests).toBeUndefined();

  writeInline("quarantined");
  const quarRes = await runWriter(writerArgs(".superman-ci/inline.json"), {
    cwd: dir,
    env: pushEnv,
    fetchFn: async (_url: string) => new Response("", { status: 200 }),
    now: AUDIT_NOW,
  });
  expect(quarRes.code).toBe(1);
  expect(quarRes.stderr).toContain("non-on or unpublished safetyLedgerPayload");
  expect(JSON.parse(readFileSync(quarRes.receipt as string, "utf8"))).toMatchObject({
    safetyLedgerPublished: true,
    cacheEntriesPublished: 0,
  });
});

test("superman cache publish handles null cacheEntries items with default clock and empty schedule cacheEntries", async () => {
  const { dir, pushEnv } = makePushWriterWorkspace();
  const payloadPath = join(dir, ".superman-ci/artifacts/gates-linux-x64/writer-payload.json");
  writeFileSync(payloadPath, JSON.stringify({ cacheEntries: [null] }));
  const nullItemRes = await runWriter(writerArgs(".superman-ci/null-item.json"), {
    cwd: dir,
    env: pushEnv,
    fetchFn: async (_url: string) => new Response("", { status: 200 }),
  });
  expect(nullItemRes.stderr).toContain("invalid cacheEntries item");

  const sched = makeWriterFixture();
  const schedPayload = JSON.parse(readFileSync(join(sched.payloadDir, "writer-payload.json"), "utf8")) as Record<
    string,
    unknown
  >;
  writeFileSync(join(sched.payloadDir, "writer-payload.json"), JSON.stringify({ ...schedPayload, cacheEntries: [] }));
  const schedOk = await runWriter(writerArgs(".superman-ci/s.json"), {
    cwd: sched.dir,
    env: sched.writerEnv,
    now: AUDIT_NOW,
  });
  expect(schedOk.code, schedOk.stderr).toBe(0);
});

test("superman cache publish handles mixed multi-payload cacheEntries and local ledger pre-validation", async () => {
  const { dir, pushEnv, commitSha, basePolicy } = makePushWriterWorkspace();
  const leg1 = join(dir, ".superman-ci/artifacts/gates-linux-x64");
  const leg2 = join(dir, ".superman-ci/artifacts/gates-macos-arm64");
  const entry = makePushCacheEntryPayload(commitSha).cacheEntries[0];
  const runPub = (r: string) =>
    runWriter(writerArgs(r), {
      cwd: dir,
      env: pushEnv,
      fetchFn: async (_url: string) => new Response("", { status: 200 }),
      now: AUDIT_NOW,
    });

  writeFileSync(join(leg1, "writer-payload.json"), "{}");
  expect((await runPub(".superman-ci/e1.json")).stderr).toContain("no safetyLedgerPayload or cacheEntries");

  mkdirSync(leg2, { recursive: true });
  writeFileSync(join(leg2, "writer-payload.json"), JSON.stringify({ cacheEntries: "not-array" }));
  const mixedInvalid = await runPub(".superman-ci/e2.json");
  expect(mixedInvalid.stderr).toContain("cacheEntries must be an array");
  expect(mixedInvalid.stderr).not.toContain("no safetyLedgerPayload");

  writeFileSync(join(leg1, "writer-payload.json"), JSON.stringify({ cacheEntries: [entry] }));
  const mixedValidAndBad = await runPub(".superman-ci/e3.json");
  expect(mixedValidAndBad.code).toBe(1);
  expect(JSON.parse(readFileSync(mixedValidAndBad.receipt as string, "utf8"))).toMatchObject({
    cacheEntriesPublished: 1,
    errors: ["cacheEntries must be an array"],
  });

  writeFileSync(join(leg1, "writer-payload.json"), "{}");
  writeFileSync(join(leg2, "g3-knip.json"), '{"gate":"G3"}\n');
  writeFileSync(join(leg2, "writer-payload.json"), JSON.stringify({ cacheEntries: [entry] }));
  writeFileSync(
    join(dir, ".superman-writer/policy.json"),
    JSON.stringify({ ...basePolicy, publishSafetyLedgerRemote: false }),
  );
  mkdirSync(join(dir, ".superman-ci/e4.json.signed-ledger.json"), { recursive: true });
  expect((await runPub(".superman-ci/e4.json")).code).toBe(0);

  writeFileSync(join(leg1, "writer-payload.json"), JSON.stringify({ safetyLedgerPayload: {} }));
  mkdirSync(join(dir, ".superman-ci/e5.json.signed-ledger.json"), { recursive: true });
  const preBlocked = await runPub(".superman-ci/e5.json");
  expect(preBlocked.code).toBe(2);
  expect(preBlocked.receipt).toBeUndefined();
});

test("superman cache publish fails closed on Node runtime without Deno fallback", async () => {
  const { dir, pushEnv } = makePushWriterWorkspace();
  let fetchCalls = 0;
  const res = await runCachePublishCommand(
    [
      "--policy",
      ".superman-writer/policy.json",
      "--artifacts",
      ".superman-ci/artifacts",
      "--receipt",
      ".superman-ci/node-refused.json",
    ],
    {
      cwd: dir,
      env: pushEnv,
      fetchFn: async (_url: string) => {
        fetchCalls += 1;
        return new Response("", { status: 200 });
      },
      now: AUDIT_NOW,
    },
  );
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("cache publish requires deno runtime (no operational node fallback)");
  expect(fetchCalls).toBe(0);
  const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
    verdict: string;
    writerRuntime: { engine: string; form: string };
  };
  expect(receipt.verdict).toBe("fail");
  expect(receipt.writerRuntime).toMatchObject({ engine: "node", form: "unknown" });
});
