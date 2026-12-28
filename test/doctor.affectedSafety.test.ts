import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { computeAffectedPolicyHash } from "../src/affected/safetyLedger.ts";
import { clearStalePassLockout, evaluateCachePermission, recordConfirmedStalePass } from "../src/cache/eligibility.ts";
import { validateStageIdentities } from "../src/cache/key.ts";
import { signSafetyLedgerEnvelope } from "../src/cache/safetyLedgerEnvelope.ts";
import { resolveLocalCacheDirectory } from "../src/cache/store.ts";
import { run as cliRun } from "../src/cli.ts";
import type { SupermanConfig } from "../src/config.ts";
import { runDoctor } from "../src/doctor.ts";
import {
  detectInitProviders,
  inspectAffectedGraphDoctor,
  inspectCacheQuarantineDoctor,
  inspectMutationAuditDoctor,
  inspectOptimizationSafetyDoctor,
  inspectRuntimeConfigDoctor,
} from "../src/doctorAffected.ts";
import type { ExecHost } from "../src/exec.ts";
import type { Http, HttpRequest } from "../src/identity.ts";
import { evaluateMutationAudit } from "../src/mergeReady/mutationAudit.ts";
import { DENO_VERSION, denoConfigTemplate, runtimeTemplate } from "../src/templates/runtime.ts";
import { affectedTestConfig, inMemoryDiff, writeValidSafetyLedger } from "./support/affectedEnv.ts";
import {
  AUDIT_NOW,
  AUDIT_NOW_MS,
  makeLatestTrustedAudit,
  makeSafetyLedgerPayload,
  signLedgerFixtureWith,
} from "./support/auditFixtures.ts";
import { nodeHost } from "./support/execHost.ts";
import { makeEd25519Keys, makeKeyInput } from "./support/gateCacheFixtures.ts";
import { git, initRepo } from "./support/git.ts";

const tempDirs: string[] = [];
const PLATFORM = `${process.platform}-${process.arch}`;
const AUDIT_NOW_ISO = AUDIT_NOW().toISOString();
const DENO_OUT = `deno ${DENO_VERSION} (stable, release, aarch64-apple-darwin)\nv8 14.2.231.9\ntypescript 5.9.2\n`;
const VALID_CONFIG = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const DAY_MS = 86_400_000;
const AUDIT_SHA = "d".repeat(40);
const QUALITY_HASH = "9".repeat(64);
const { privateKey: APP_KEY } = generateKeyPairSync("rsa", {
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDoctorRepo(patchConfig?: (cfg: Record<string, unknown>) => void) {
  const root = makeTempDir("superman-doctor-t24-");
  const cfg = JSON.parse(VALID_CONFIG) as Record<string, unknown>;
  const affected = cfg.affected as { enabled: boolean; cache: { local: boolean; actions: boolean } };
  affected.enabled = false;
  affected.cache.local = false;
  affected.cache.actions = false;
  patchConfig?.(cfg);
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(cfg, null, 2));
  writeFileSync(
    join(root, "superman.lock.json"),
    JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools: { deno: DENO_VERSION, trivy: "0.76.1", node: "26" },
    }),
  );
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, ".superman", "ci"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export {};\n");
  writeFileSync(
    join(root, ".superman", "ci", "tool-assets.json"),
    JSON.stringify({
      deno: {
        version: DENO_VERSION,
        [PLATFORM]: { binarySha256: sha("deno") },
        digests: [{ name: "entry", path: "src/main.ts", sha256: sha("export {};\n") }],
      },
    }),
  );
  const denoBin = join(root, "deno");
  writeFileSync(denoBin, "deno");
  const key = join(root, "app.pem");
  writeFileSync(key, APP_KEY);
  chmodSync(key, 0o600);
  return {
    root,
    config: cfg as unknown as SupermanConfig,
    env: {
      ARCHGATE_TELEMETRY: "0",
      SUPERMAN_APP_KEY_PATH: key,
      SUPERMAN_DENO_BIN: denoBin,
      SUPERMAN_NODE_BIN: "node",
      PATH: "/bin",
    } as Record<string, string | undefined>,
    denoBin,
  };
}

function makeFakeDoctorHost(denoBin: string, includeTrivy = true, commonDir = ".git"): ExecHost {
  const routes: {
    match: (program: string, args: string[]) => boolean;
    stdout?: string;
    code?: number;
    missing?: boolean;
  }[] = [
    { match: (p, a) => p === "gh" && a[0] === "auth", stdout: "Logged in as bot\n" },
    { match: (p, a) => p === "git" && a[0] === "remote", stdout: "https://github.com/r3dlex/superman.git\n" },
    { match: (p, a) => p === "git" && a[0] === "config", stdout: "", code: 1 },
    { match: (p, a) => p === "git" && a[1] === "--git-path", stdout: ".git/superman/receipts\n" },
    { match: (p, a) => p === "git" && a.includes("--git-common-dir"), stdout: `${commonDir}\n` },
    { match: (p, a) => p === "git" && a[1] === "HEAD", stdout: `${"a".repeat(40)}\n` },
    { match: (p) => p === "trivy", stdout: "Version: 0.76.1\n", missing: !includeTrivy },
    { match: (p, a) => p === denoBin && a[0] === "--version", stdout: DENO_OUT },
    { match: (p, a) => p === "node" && a[0] === "--version", stdout: "v26.5.0\n" },
    { match: (p, a) => p === "node" && a[0] === "-p", stdout: "undefined\n" },
  ];
  class FakeCommand {
    private readonly route: (typeof routes)[number];
    constructor(program: string, options: { args: string[] }) {
      const hit = routes.find((entry) => entry.match(program, options.args));
      if (!hit) throw new Error(`unexpected ${program} ${options.args.join(" ")}`);
      if (hit.missing) throw Object.assign(new Error(`missing ${program}`), { name: "NotFound" });
      this.route = hit;
    }
    spawn() {
      const stdout = this.route.stdout ?? "";
      return {
        pid: 1,
        stdout: new ReadableStream<Uint8Array>({
          start(c) {
            if (stdout) c.enqueue(new TextEncoder().encode(stdout));
            c.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
        status: Promise.resolve({ code: this.route.code ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  return {
    Command: FakeCommand as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
    mainModule: "file:///repo/src/main.ts",
    execPath: () => denoBin,
  } as unknown as ExecHost;
}

const fakeDoctorHttp: Http = async (url: string, _init: HttpRequest) => {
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
      token: "ghs_tok",
      expires_at: new Date(AUDIT_NOW_MS + 3_600_000).toISOString(),
      permissions: EXPECTED_PERMISSIONS,
      repository_selection: "selected",
      repositories: [{ full_name: "r3dlex/superman" }],
    },
    "https://api.github.com/installation/repositories?per_page=100&page=1": {
      total_count: 1,
      repositories: [{ full_name: "r3dlex/superman" }],
    },
  };
  return {
    status: url in routes ? 200 : 404,
    text: async () => JSON.stringify(routes[url] ?? { message: "not found" }),
  };
};

function makeDelegationBundle() {
  const leg = (platform: string) => ({
    platform,
    delegatedToPlatform: "linux-x64",
    canonicalRunId: 8001,
    canonicalAttempt: 1,
    evaluatedSha: AUDIT_SHA,
    nativeBridgePassed: true,
    boundaryControlsPassed: true,
    boundaryControls: ["path-policy"],
    reason: "canonical broad mutation on linux-x64",
  });
  return {
    canonicalRun: {
      platform: "linux-x64",
      approvedProfileId: "linux-x64-primary",
      canonicalRunId: 8001,
      canonicalAttempt: 1,
      evaluatedSha: AUDIT_SHA,
      status: "pass",
    },
    delegatedLegs: [leg("macos-arm64"), leg("linux-arm64")],
  };
}

function writeMutationAuditBundle(
  root: string,
  options: {
    activatedAt?: string;
    attempts: Record<string, unknown>[];
    findings?: Record<string, unknown>[];
    contractMap?: { contract: string; paths: string[] }[];
  },
) {
  const ciDir = join(root, ".superman", "ci");
  mkdirSync(ciDir, { recursive: true });
  writeFileSync(
    join(ciDir, "bootstrap.json"),
    JSON.stringify({ version: 1, policyInputs: [], tools: { stryker: "10.1.1" }, stages: {}, delegations: {} }),
  );
  writeFileSync(
    join(ciDir, "execution-profiles.json"),
    JSON.stringify({ version: 1, profiles: [{ id: "linux-x64-primary", platform: "linux-x64" }] }),
  );
  writeFileSync(
    join(ciDir, "broad-audit-state.json"),
    JSON.stringify({
      version: 1,
      activatedAt: options.activatedAt ?? new Date(AUDIT_NOW_MS - 10 * DAY_MS).toISOString(),
      expectedQualityInputsHash: QUALITY_HASH,
      attempts: options.attempts,
      findings: options.findings ?? [],
      ...(options.contractMap ? { contractMap: options.contractMap } : {}),
    }),
  );
}

function acceptedAttempt(completedAt: string): Record<string, unknown> {
  return {
    id: "audit-1",
    sha: AUDIT_SHA,
    completedAt,
    status: "accepted",
    profile: "broad",
    qualityInputsHash: QUALITY_HASH,
    delegation: makeDelegationBundle(),
  };
}

function writeSignedLedger(
  root: string,
  config: SupermanConfig,
  keys: ReturnType<typeof makeEd25519Keys>,
  overrides: Record<string, unknown> = {},
) {
  const updatedAt = (overrides.updatedAt as string | undefined) ?? "2026-12-16T10:00:00.000Z";
  const payload = makeSafetyLedgerPayload(computeAffectedPolicyHash(config.affected), {
    repo: config.forge.repo,
    baseBranch: config.forge.baseBranch,
    providers: {},
    updatedAt,
    ...overrides,
  });
  const signed = signLedgerFixtureWith(signSafetyLedgerEnvelope, {
    payload,
    privateKeyPem: keys.privateKeyPem,
    publicKeyPem: keys.publicKeyPem,
    signedAt: updatedAt,
  });
  mkdirSync(join(root, ".superman-ci"), { recursive: true });
  writeFileSync(join(root, ".superman-ci/safety-ledger.json"), signed.serialized, "utf8");
}

test("doctor on a fixture with only glob mappings prints a warning, exits 0, and preserves receipt evidence", async () => {
  const repo = makeDoctorRepo((cfg) => {
    (cfg.affected as Record<string, unknown>).providers = ["glob"];
    (cfg.affected as Record<string, unknown>).globs = [{ match: "src/**", target: "all", test: ["test/a.test.ts"] }];
  });
  const res = await cliRun(["doctor"], {
    cwd: repo.root,
    host: makeFakeDoctorHost(repo.denoBin),
    env: repo.env,
    http: fakeDoctorHttp,
    now: () => AUDIT_NOW_MS,
  });
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain("doctor: ok");
  expect(res.stdout).toContain("glob mappings");
  const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
    tools: { affectedGraph?: string };
    results: { gate: string; status: string; evidence?: Record<string, unknown> }[];
  };
  expect(receipt.tools.affectedGraph).toBe("full-typecheck-fallback");
  expect(receipt.results).toContainEqual(
    expect.objectContaining({
      gate: "affected-graph",
      status: "unarmed",
      evidence: expect.objectContaining({ globOnly: true, typecheckMode: "full-typecheck-fallback" }),
    }),
  );
});

function writeCompositeProjectWorkspace(root: string): {
  coreCmd: string[];
  appCmd: string[];
  leafCmd: string[];
  candidateFiles: string[];
} {
  mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
  mkdirSync(join(root, "packages", "app", "src"), { recursive: true });
  mkdirSync(join(root, "packages", "leaf", "src"), { recursive: true });
  writeFileSync(join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { composite: true } }));
  writeFileSync(
    join(root, "packages", "core", "tsconfig.json"),
    JSON.stringify({ extends: "../../tsconfig.base.json", include: ["src/**"] }),
  );
  writeFileSync(
    join(root, "packages", "app", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**"], references: [{ path: "../core" }] }),
  );
  writeFileSync(
    join(root, "packages", "leaf", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**"] }),
  );
  writeFileSync(join(root, "packages", "core", "src", "index.ts"), "export const core = 1;\n");
  writeFileSync(join(root, "packages", "app", "src", "index.ts"), "export const app = 2;\n");
  writeFileSync(join(root, "packages", "leaf", "src", "index.ts"), "export const leaf = 3;\n");
  return {
    coreCmd: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
    appCmd: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
    leafCmd: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/leaf/tsconfig.json"],
    candidateFiles: [
      "tsconfig.base.json",
      "packages/core/tsconfig.json",
      "packages/app/tsconfig.json",
      "packages/leaf/tsconfig.json",
      "packages/core/src/index.ts",
      "packages/app/src/index.ts",
      "packages/leaf/src/index.ts",
    ],
  };
}

function makeCompositeProjectsConfig(
  base: SupermanConfig,
  ws: ReturnType<typeof writeCompositeProjectWorkspace>,
): SupermanConfig {
  return {
    ...base,
    gates: { ...base.gates, typecheck: [ws.coreCmd, ws.appCmd, ws.leafCmd] },
    affected: {
      ...base.affected,
      enabled: true,
      providers: ["ts", "glob"],
      globs: [
        { match: "packages/core/**", target: "core-tests", test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
        { match: "packages/app/**", target: "app-tests", test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
        { match: "packages/leaf/**", target: "leaf-tests", test: ["pnpm", "exec", "vitest", "run", "packages/leaf"] },
      ],
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "core",
            root: "packages/core",
            match: ["packages/core/**"],
            inputs: ["tsconfig.base.json"],
            command: ws.coreCmd,
          },
          { id: "app", root: "packages/app", match: ["packages/app/**"], references: ["core"], command: ws.appCmd },
          { id: "leaf", root: "packages/leaf", match: ["packages/leaf/**"], command: ws.leafCmd },
        ],
      },
    },
  } as SupermanConfig;
}

test("inspectAffectedGraphDoctor and evaluateChangeModel verify composite compiler project graphs and HF1 edge fallback", async () => {
  const repo = makeDoctorRepo((cfg) => {
    (cfg.affected as Record<string, unknown>).providers = "auto";
    (cfg.affected as Record<string, unknown>).globs = [{ match: "src/**", target: "all", test: ["test/a.test.ts"] }];
  });
  expect((await inspectAffectedGraphDoctor(repo.root, repo.config)).globOnly).toBe(true);
  const ws = writeCompositeProjectWorkspace(repo.root);
  const validConfig = makeCompositeProjectsConfig(repo.config, ws);
  const graphStatus = await inspectAffectedGraphDoctor(repo.root, validConfig);
  expect(graphStatus).toMatchObject({
    typecheckMode: "verified-projects",
    verifiedProjectCount: 3,
    warning: undefined,
  });
  expect(graphStatus.detail).toContain("referenced edges fall back to full typecheck");

  const readOptional = (rel: string): string | undefined => {
    try {
      return readFileSync(join(repo.root, rel), "utf8");
    } catch {
      return undefined;
    }
  };
  const makeDiff = (changed: string) => ({
    ...inMemoryDiff([{ path: changed, status: "M" }], ws.candidateFiles),
    readContent: async (rel: string) => readOptional(rel),
    readBlob: async (_rev: string, rel: string) => readOptional(rel),
  });
  const leafPlan = await evaluateChangeModel({
    root: repo.root,
    config: validConfig,
    stage: "ci",
    affectedRequested: true,
    diff: makeDiff("packages/leaf/src/index.ts"),
    safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
  });
  expect(leafPlan.mode).toBe("affected");
  expect(leafPlan.typecheckFallback).toBeNull();
  expect(leafPlan.targets.some((t) => JSON.stringify(t.commands.typecheck) === JSON.stringify(ws.leafCmd))).toBe(true);

  const edgePlan = await evaluateChangeModel({
    root: repo.root,
    config: validConfig,
    stage: "ci",
    affectedRequested: true,
    diff: makeDiff("packages/core/src/index.ts"),
    safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
  });
  expect(edgePlan.typecheckFallback?.reason).toContain("references changed compiler project core");
});

test("inspectAffectedGraphDoctor rejects composite=false and non-relative extends", async () => {
  const repo = makeDoctorRepo();
  mkdirSync(join(repo.root, "packages", "a"), { recursive: true });
  const aCmd = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json"];
  const check = (projects: unknown[], typecheck: unknown = [aCmd]) =>
    inspectAffectedGraphDoctor(repo.root, {
      ...repo.config,
      gates: { ...repo.config.gates, typecheck },
      affected: {
        ...repo.config.affected,
        enabled: false,
        providers: ["ts"],
        typecheck: { mode: "verified-projects", projects },
      },
    } as SupermanConfig);

  writeFileSync(join(repo.root, "packages", "a", "tsconfig.json"), JSON.stringify({ compilerOptions: {} }));
  expect((await check([{ id: "a", root: "packages/a", match: ["packages/a/**"], command: aCmd }])).warning).toContain(
    "compilerOptions.composite: true",
  );
  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ extends: "@acme/tsconfig", compilerOptions: { composite: true } }),
  );
  expect((await check([{ id: "a", root: "packages/a", match: ["packages/a/**"], command: aCmd }])).warning).toContain(
    "not a relative path",
  );
});

test("inspectAffectedGraphDoctor rejects gates.typecheck mismatch and reference drift", async () => {
  const repo = makeDoctorRepo();
  mkdirSync(join(repo.root, "packages", "a"), { recursive: true });
  mkdirSync(join(repo.root, "packages", "b"), { recursive: true });
  const aCmd = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json"];
  const bCmd = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/b/tsconfig.json"];
  const check = (projects: unknown[], typecheck: unknown = [aCmd]) =>
    inspectAffectedGraphDoctor(repo.root, {
      ...repo.config,
      gates: { ...repo.config.gates, typecheck },
      affected: {
        ...repo.config.affected,
        enabled: false,
        providers: ["ts"],
        typecheck: { mode: "verified-projects", projects },
      },
    } as SupermanConfig);
  const aProj = { id: "a", root: "packages/a", match: ["packages/a/**"], command: aCmd };
  const bProj = { id: "b", root: "packages/b", match: ["packages/b/**"], command: bCmd };
  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: "../b" }] }),
  );
  writeFileSync(
    join(repo.root, "packages", "b", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true } }),
  );
  expect((await check([aProj, bProj], [aCmd, bCmd])).warning).toContain("which a does not declare");
  expect((await check([aProj], [["pnpm", "exec", "tsrs", "--noEmit"]])).warning).toContain(
    "no declared compiler project's command",
  );
});

test("inspectAffectedGraphDoctor enforces ambient input declarations and exact extends resolution", async () => {
  const repo = makeDoctorRepo();
  mkdirSync(join(repo.root, "packages", "a"), { recursive: true });
  const aCmd = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json"];
  const check = async (projects: unknown[]) =>
    (
      await inspectAffectedGraphDoctor(repo.root, {
        ...repo.config,
        gates: { ...repo.config.gates, typecheck: [aCmd] },
        affected: {
          ...repo.config.affected,
          enabled: false,
          providers: ["ts"],
          typecheck: { mode: "verified-projects", projects },
        },
      } as SupermanConfig)
    ).warning;

  writeFileSync(join(repo.root, "tsconfig.shared.json"), JSON.stringify({ compilerOptions: { composite: true } }));
  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ extends: "../../tsconfig.shared.json", include: ["src/**"] }),
  );
  expect(await check([{ id: "a", root: "packages/a", match: ["packages/a/**"], command: aCmd }])).toContain(
    "without a declared input",
  );
  expect(
    await check([
      { id: "a", root: "packages/a", match: ["packages/a/**"], inputs: ["tsconfig.shared.json"], command: aCmd },
    ]),
  ).toBeUndefined();

  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { composite: true, paths: { "@shared/*": ["../../shared/*"] } },
      include: ["src/**"],
    }),
  );
  expect(await check([{ id: "a", root: "packages/a", match: ["packages/a/**"], command: aCmd }])).toContain(
    "compilerOptions.paths",
  );

  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ extends: "../../tsconfig.shared", compilerOptions: { composite: true }, include: ["src/**"] }),
  );
  expect(
    await check([
      { id: "a", root: "packages/a", match: ["packages/a/**"], inputs: ["tsconfig.shared/**"], command: aCmd },
    ]),
  ).toContain("cannot read tsconfig.shared");
});

test("inspectAffectedGraphDoctor enforces HF1 emitted output absence for outDir, tsBuildInfoFile, and beside sources", async () => {
  const repo = makeDoctorRepo();
  mkdirSync(join(repo.root, "packages", "a", "src"), { recursive: true });
  const aCmd = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json"];
  const check = async () =>
    (
      await inspectAffectedGraphDoctor(repo.root, {
        ...repo.config,
        gates: { ...repo.config.gates, typecheck: [aCmd] },
        affected: {
          ...repo.config.affected,
          enabled: false,
          providers: ["ts"],
          typecheck: {
            mode: "verified-projects",
            projects: [{ id: "a", root: "packages/a", match: ["packages/a/**"], command: aCmd }],
          },
        },
      } as SupermanConfig)
    ).warning;

  mkdirSync(join(repo.root, "packages", "a", "dist"), { recursive: true });
  writeFileSync(join(repo.root, "packages", "a", "dist", "index.js"), "export {};\n");
  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true, outDir: "dist" }, include: ["src/**"] }),
  );
  expect(await check()).toContain("outDir packages/a/dist");
  rmSync(join(repo.root, "packages", "a", "dist"), { recursive: true, force: true });

  writeFileSync(join(repo.root, "packages", "a", "build.tsbuildinfo"), "{}");
  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true, tsBuildInfoFile: "build.tsbuildinfo" }, include: ["src/**"] }),
  );
  expect(await check()).toContain("tsBuildInfoFile");
  rmSync(join(repo.root, "packages", "a", "build.tsbuildinfo"), { force: true });

  writeFileSync(join(repo.root, "packages", "a", "src", "index.ts"), "export const x = 1;\n");
  writeFileSync(join(repo.root, "packages", "a", "src", "index.d.ts"), "export declare const x: number;\n");
  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**"] }),
  );
  expect(await check()).toContain("beside its sources");
  rmSync(join(repo.root, "packages", "a", "src", "index.d.ts"), { force: true });

  writeFileSync(join(repo.root, "packages", "a", "tsconfig.tsbuildinfo"), "{}");
  expect(await check()).toContain("beside its sources");
  rmSync(join(repo.root, "packages", "a", "tsconfig.tsbuildinfo"), { force: true });
  expect(await check()).toBeUndefined();
});

function makePackageAChecker(repo: ReturnType<typeof makeDoctorRepo>) {
  mkdirSync(join(repo.root, "packages", "a", "src"), { recursive: true });
  const aCmd = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json"];
  return async () =>
    (
      await inspectAffectedGraphDoctor(repo.root, {
        ...repo.config,
        gates: { ...repo.config.gates, typecheck: [aCmd] },
        affected: {
          ...repo.config.affected,
          enabled: false,
          providers: ["ts"],
          typecheck: {
            mode: "verified-projects",
            projects: [{ id: "a", root: "packages/a", match: ["packages/a/**"], command: aCmd }],
          },
        },
      } as SupermanConfig)
    ).warning;
}

test("inspectAffectedGraphDoctor resolves configDir/absolute paths and outFile stems", async () => {
  const repo = makeDoctorRepo();
  const check = makePackageAChecker(repo);
  const cfgDirToken = `${"$"}{configDir}`;
  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true, rootDir: `${cfgDirToken}/src` }, files: ["src/index.ts"] }),
  );
  expect(await check()).toBeUndefined();

  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true, typeRoots: ["/abs/types"] }, include: ["src/**"] }),
  );
  expect(await check()).toContain("compilerOptions.typeRoots");

  mkdirSync(join(repo.root, "packages", "a", "out"), { recursive: true });
  writeFileSync(join(repo.root, "packages", "a", "out", "bundle.d.ts"), "export {};\n");
  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true, outFile: "out/bundle.js" }, include: ["src/**"] }),
  );
  expect(await check()).toContain("outFile");
});

test("inspectAffectedGraphDoctor allows empty outDir and rejects project symlinks", async () => {
  const repo = makeDoctorRepo();
  const check = makePackageAChecker(repo);
  mkdirSync(join(repo.root, "packages", "a", "empty-dist"), { recursive: true });
  mkdirSync(join(repo.root, "packages", "a", "node_modules"), { recursive: true });
  writeFileSync(join(repo.root, "packages", "a", "node_modules", "ignored.tsbuildinfo"), "{}");
  writeFileSync(join(repo.root, "packages", "a", "src", "types.d.ts"), "export type T = string;\n");
  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true, outDir: "empty-dist" }, include: ["src/**"] }),
  );
  expect(await check()).toBeUndefined();

  symlinkSync(
    join(repo.root, "packages", "a", "src", "types.d.ts"),
    join(repo.root, "packages", "a", "src", "link.ts"),
  );
  expect(await check()).toContain("symlink");
});

test("inspectAffectedGraphDoctor enforces localPackageRefusal, workspaceLinkRefusal, and escaping outDir paths", async () => {
  const repo = makeDoctorRepo();
  mkdirSync(join(repo.root, "packages", "a", "src"), { recursive: true });
  writeFileSync(join(repo.root, "packages", "a", "src", "index.ts"), "export const a = 1;\n");
  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**"] }),
  );
  const aCmd = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json"];
  const check = async () =>
    (
      await inspectAffectedGraphDoctor(repo.root, {
        ...repo.config,
        gates: { ...repo.config.gates, typecheck: [aCmd] },
        affected: {
          ...repo.config.affected,
          enabled: false,
          providers: ["ts"],
          typecheck: {
            mode: "verified-projects",
            projects: [{ id: "a", root: "packages/a", match: ["packages/a/**"], command: aCmd }],
          },
        },
      } as SupermanConfig)
    ).warning;

  for (const outDir of ["../../../outside", "../../..", "/abs/out"]) {
    writeFileSync(
      join(repo.root, "packages", "a", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { composite: true, outDir }, include: ["src/**"] }),
    );
    expect(await check(), outDir).toContain("escapes repository root");
  }

  writeFileSync(
    join(repo.root, "packages", "a", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**"] }),
  );
  writeFileSync(join(repo.root, "package.json"), JSON.stringify({ dependencies: { "@acme/b": "workspace:*" } }));
  expect(await check()).toContain("local package");
  rmSync(join(repo.root, "package.json"));

  mkdirSync(join(repo.root, "packages", "b"), { recursive: true });
  mkdirSync(join(repo.root, "node_modules"), { recursive: true });
  symlinkSync(join(repo.root, "packages", "b"), join(repo.root, "node_modules", "linked-b"));
  expect(await check()).toContain("inside the repository");
});

test("inspectAffectedGraphDoctor falls back to full typecheck on structural graph errors", async () => {
  const repo = makeDoctorRepo();
  mkdirSync(join(repo.root, "packages", "a"), { recursive: true });
  mkdirSync(join(repo.root, "packages", "b"), { recursive: true });
  for (const name of ["a", "b"]) {
    writeFileSync(
      join(repo.root, "packages", name, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { composite: true } }),
    );
  }
  const aCmd = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json"];
  const bCmd = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/b/tsconfig.json"];
  const aProj = { id: "a", root: "packages/a", match: ["packages/a/**"], command: aCmd };
  const bProj = { id: "b", root: "packages/b", match: ["packages/b/**"], command: bCmd };
  const cases: [string, unknown[], unknown, string][] = [
    ["duplicate id", [aProj, { ...bProj, id: "a" }], [aCmd, bCmd], "duplicate verified typecheck project id: a"],
    ["unknown ref", [{ ...aProj, references: ["missing"] }], [aCmd], "unknown project reference missing in a"],
    [
      "cycle",
      [
        { ...aProj, references: ["b"] },
        { ...bProj, references: ["a"] },
      ],
      [aCmd, bCmd],
      "cyclic references in affected.typecheck.projects",
    ],
    [
      "unsafe root",
      [{ ...aProj, root: "../outside", match: ["src/**"] }],
      [aCmd],
      "unsafe typecheck project root for a",
    ],
    ["non-tsrs command", [{ ...aProj, command: ["tsc"] }], [["tsc"]], "tsrs --noEmit"],
  ];
  for (const [label, projects, typecheck, expected] of cases) {
    const status = await inspectAffectedGraphDoctor(repo.root, {
      ...repo.config,
      gates: { ...repo.config.gates, typecheck },
      affected: {
        ...repo.config.affected,
        enabled: false,
        providers: ["ts"],
        typecheck: { mode: "verified-projects", projects },
      },
    } as SupermanConfig);
    expect(status.typecheckMode, label).toBe("full-typecheck-fallback");
    expect(status.warning, label).toContain("verified compiler project graph invalid");
    expect(status.warning, label).toContain(expected);
  }
});

test("gate change selects its unit test and broadly declared cli-process tests with honest reason chains without selecting unrelated unit tests", async () => {
  const root = makeTempDir("superman-affected-gate-");
  for (const sub of ["src/gates", "test", "prompts"]) mkdirSync(join(root, sub), { recursive: true });
  const files: Record<string, string> = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src", "test"] }),
    "src/gates/lint.ts": "export const lintGate = () => true;\n",
    "src/gates/other.ts": "export const otherGate = () => true;\n",
    "test/gate.lint.test.ts": 'import { lintGate } from "../src/gates/lint.ts";\nlintGate();\n',
    "test/gate.other.test.ts": 'import { otherGate } from "../src/gates/other.ts";\notherGate();\n',
    "test/cli.process.test.ts": "export const cliProcess = true;\n",
    "prompts/review.md": "# runtime prompt\n",
  };
  for (const [rel, content] of Object.entries(files)) writeFileSync(join(root, rel), content);
  const diff = {
    ...inMemoryDiff([{ path: "src/gates/lint.ts", status: "M" }], Object.keys(files)),
    readContent: async (rel: string) => files[rel],
    readBlob: async (_rev: string, rel: string) => files[rel],
  };
  const cfg = affectedTestConfig({
    providers: ["ts", "glob"],
    globs: [
      {
        match: "test/cli.process.test.ts",
        target: "cli-process-suite",
        kind: "cli-process",
        test: ["test/cli.process.test.ts"],
      },
    ],
    ignore: ["docs/**", ".scratch/**"],
  });
  const plan = await evaluateChangeModel({
    root,
    config: cfg,
    stage: "ci",
    affectedRequested: true,
    diff,
    safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
  });
  expect(plan.mode).toBe("affected");
  const selectedFiles = plan.targets.flatMap((t) => t.files);
  expect(selectedFiles).toContain("test/gate.lint.test.ts");
  expect(selectedFiles).not.toContain("test/gate.other.test.ts");
  const cliTarget = plan.targets.find((t) => t.kind === "cli-process");
  expect(cliTarget?.reasons.join("\n")).toContain("src/gates/lint.ts");
  expect(cliTarget?.reasons.join("\n")).toContain("cli-process");

  const mdPlan = await evaluateChangeModel({
    root,
    config: cfg,
    stage: "ci",
    affectedRequested: true,
    diff: { ...diff, changedFiles: [{ path: "prompts/review.md", status: "M" }] },
    safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
  });
  expect(mdPlan.mode).toBe("full");
});

test("doctor verifies fresh signed safety ledger with latestTrustedAudit and flags signed-but-stale as expired", async () => {
  const keys = makeEd25519Keys();
  const repo = makeDoctorRepo((cfg) => {
    (cfg.affected as Record<string, unknown>).enabled = true;
    ((cfg.affected as Record<string, unknown>).cache as Record<string, unknown>).remote = {
      url: "https://r2.example.test/bucket",
      bucketPrefix: "superman",
      publicKey: keys.publicKeyPem,
    };
  });
  writeSignedLedger(repo.root, repo.config, keys);
  const doctorOptions = {
    cwd: repo.root,
    host: makeFakeDoctorHost(repo.denoBin),
    env: repo.env,
    http: fakeDoctorHttp,
    now: () => AUDIT_NOW_MS,
    latestTrustedAudit: makeLatestTrustedAudit(),
  };
  const freshRes = await runDoctor(doctorOptions);
  expect(freshRes.code, freshRes.stderr).toBe(0);
  const freshRec = JSON.parse(readFileSync(freshRes.receipt as string, "utf8")) as {
    tools: { optimizationSafety?: string; mutationAudit?: string };
    results: { gate: string; status: string; evidence?: Record<string, unknown> }[];
  };
  expect(freshRec.tools.optimizationSafety).toBe("on");
  expect(freshRec.results).toContainEqual(
    expect.objectContaining({
      gate: "optimization-safety",
      status: "pass",
      evidence: expect.objectContaining({ uncachedFullFallback: false, selectionMissRate: 0 }),
    }),
  );
  expect(freshRec.results).toContainEqual(expect.objectContaining({ gate: "mutation-audit", status: "n/a" }));
  expect(freshRec.results.some((r) => r.gate === "runtime-config")).toBe(false);

  const staleAt = new Date(AUDIT_NOW_MS - 72 * 3_600_000).toISOString();
  writeSignedLedger(repo.root, repo.config, keys, { updatedAt: staleAt });
  const staleOptions = { ...doctorOptions, host: makeFakeDoctorHost(repo.denoBin) };
  const staleRes = await runDoctor(staleOptions);
  expect(staleRes.code).toBe(0);
  expect(staleRes.stdout).toContain("expired");
  expect(staleRes.stdout).toContain("falling back to uncached full execution");
});

test("doctor warns on missing ledger when affected or cache is enabled and fails closed on symlinks", async () => {
  const missingRepo = makeDoctorRepo((cfg) => {
    (cfg.affected as Record<string, unknown>).enabled = true;
  });
  const missingRes = await cliRun(["doctor"], {
    cwd: missingRepo.root,
    host: makeFakeDoctorHost(missingRepo.denoBin),
    env: missingRepo.env,
    http: fakeDoctorHttp,
    now: () => AUDIT_NOW_MS,
  });
  expect(missingRes.code).toBe(0);
  expect(missingRes.stdout).toContain("optimization safety ledger is missing");
  const missingRec = JSON.parse(readFileSync(missingRes.receipt as string, "utf8")) as {
    results: { gate: string; evidence?: Record<string, unknown> }[];
  };
  expect(missingRec.results).toContainEqual(
    expect.objectContaining({
      gate: "optimization-safety",
      evidence: expect.objectContaining({ uncachedFullFallback: true, selectionMissRate: null }),
    }),
  );

  const cacheOnlyRepo = makeDoctorRepo((cfg) => {
    ((cfg.affected as Record<string, unknown>).cache as Record<string, unknown>).local = true;
  });
  const check = (root: string, config: SupermanConfig, env: Record<string, string | undefined>) =>
    inspectOptimizationSafetyDoctor({ cwd: root, config, env, now: AUDIT_NOW, activeProviders: [] });
  expect(check(cacheOnlyRepo.root, cacheOnlyRepo.config, {})).toMatchObject({ configured: true, state: "missing" });
  expect(check(missingRepo.root, { ...missingRepo.config, affected: undefined } as SupermanConfig, {})).toMatchObject({
    configured: false,
    state: "not-configured",
  });
  expect(check(missingRepo.root, missingRepo.config, { SUPERMAN_SAFETY_LEDGER: "bad\npath" })).toMatchObject({
    configured: true,
    state: "untrustworthy",
  });

  const parentSymOutside = makeTempDir("superman-ledger-parent-outside-");
  symlinkSync(parentSymOutside, join(missingRepo.root, "linked-dir"));
  expect(
    check(missingRepo.root, missingRepo.config, { SUPERMAN_SAFETY_LEDGER: "linked-dir/safety-ledger.json" }).warning,
  ).toContain("symlink");

  mkdirSync(join(missingRepo.root, ".superman-ci"), { recursive: true });
  symlinkSync(join(missingRepo.root, "nonexistent.json"), join(missingRepo.root, ".superman-ci", "safety-ledger.json"));
  expect(check(missingRepo.root, missingRepo.config, {}).warning).toContain("symlink");
});

test("AC #11: unapproved runtime profile is refused even when gate cache is disabled", () => {
  const keyInput = makeKeyInput();
  const shimError = validateStageIdentities(keyInput.executionIdentity, {
    ...keyInput.runtimeIdentity,
    realNodeHostVerified: false,
  });
  expect(shimError).toContain("deno shim");

  const perm = evaluateCachePermission({
    gate: "G2-test",
    stage: "ci",
    safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
    cacheEnabled: false,
    runtimeProfileApproved: false,
  });
  expect(perm.readAllowed).toBe(false);
  expect(perm.writeAllowed).toBe(false);
  expect(perm.uncachedFullRequired).toBe(true);
  expect(perm.policyRefusal).toContain("approval");
});

test("AC #12: complete-scope and critical gates never shrink and quarantined providers fall back to uncached full", async () => {
  const root = makeTempDir("superman-ac12-");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true }, include: ["src", "test"] }),
  );
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "test", "a.test.ts"), 'import { a } from "../src/a.ts";\nvoid a;\n');
  const readOptional = (rel: string): string | undefined => {
    try {
      return readFileSync(join(root, rel), "utf8");
    } catch {
      return undefined;
    }
  };
  const diff = {
    ...inMemoryDiff([{ path: "src/a.ts", status: "M" }], ["tsconfig.json", "src/a.ts", "test/a.test.ts"]),
    readContent: async (rel: string) => readOptional(rel),
    readBlob: async (_rev: string, rel: string) => readOptional(rel),
  };
  const cfg = affectedTestConfig({ providers: ["ts"] });
  const healthyPlan = await evaluateChangeModel({
    root,
    config: cfg,
    stage: "ci",
    affectedRequested: true,
    diff,
    safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
  });
  expect(healthyPlan.mode).toBe("affected");
  expect(healthyPlan.execution.completeScopeGates).toContain("G5");
  expect(healthyPlan.criticalAcceptance.outsideOrdinarySelection).toBe(true);
  expect(healthyPlan.criticalAcceptance.cacheReuseAllowed).toBe(false);

  const quarantinedPlan = await evaluateChangeModel({
    root,
    config: cfg,
    stage: "ci",
    affectedRequested: true,
    diff,
    safetyLedger: {
      state: "quarantined",
      selectionMissRate: 0.02,
      cacheQuarantines: [],
      reason: "provider ts quarantined on first confirmed miss",
    },
  });
  expect(quarantinedPlan.mode).toBe("full");
  expect(quarantinedPlan.execution.uncachedFullRequired).toBe(true);
  expect(quarantinedPlan.execution.cacheReuseAllowed).toBe(false);
});

test("doctor reads real local lockouts from <commonGitDir>/superman/cache/lockouts.json including linked worktrees", async () => {
  const mainRepo = initRepo("superman-doctor-wt-main-");
  tempDirs.push(mainRepo);
  writeFileSync(join(mainRepo, "README.md"), "# wt\n");
  git(mainRepo, "add", "-A");
  git(mainRepo, "commit", "-qm", "init");

  const wtDir = join(makeTempDir("superman-doctor-wt-link-"), "linked");
  git(mainRepo, "worktree", "add", "-q", "-b", "wt-branch", wtDir);
  const resolved = await resolveLocalCacheDirectory(wtDir, { host: nodeHost() });
  expect(resolved.ok).toBe(true);
  if (!resolved.ok) return;

  recordConfirmedStalePass(resolved.lockoutsPath, {
    gate: "G5",
    inputModelHash: "sha256-old",
    key: "sha256-key",
    detectedAt: AUDIT_NOW_ISO,
    reason: "confirmed stale pass",
  });

  const repo = makeDoctorRepo();
  const resLocked = await cliRun(["doctor"], {
    cwd: repo.root,
    host: makeFakeDoctorHost(repo.denoBin, true, resolved.commonGitDir),
    env: repo.env,
    http: fakeDoctorHttp,
    now: () => AUDIT_NOW_MS,
  });
  expect(resLocked.code, resLocked.stderr).toBe(0);
  expect(resLocked.stdout).toContain("cache quarantine active");
  const recLocked = JSON.parse(readFileSync(resLocked.receipt as string, "utf8")) as {
    tools: { cacheQuarantine?: string };
    results: { gate: string; status: string; evidence?: Record<string, unknown> }[];
  };
  expect(recLocked.tools.cacheQuarantine).toBe("quarantined");
  expect(recLocked.results).toContainEqual(
    expect.objectContaining({
      gate: "cache-quarantine",
      status: "unarmed",
      evidence: expect.objectContaining({ quarantined: true, localActiveLockouts: 1 }),
    }),
  );
});

test("cache quarantine clears after reviewed recovery and fails closed on path escape or failed common-dir resolution", () => {
  const repo = makeDoctorRepo();
  const lockoutsPath = join(repo.root, ".git", "superman", "cache", "lockouts.json");
  recordConfirmedStalePass(lockoutsPath, {
    gate: "G5",
    inputModelHash: "sha256-old",
    key: "sha256-key",
    detectedAt: AUDIT_NOW_ISO,
    reason: "confirmed stale pass",
  });
  expect(inspectCacheQuarantineDoctor({ cwd: repo.root, env: {} }).quarantined).toBe(true);

  expect(
    clearStalePassLockout(lockoutsPath, {
      gate: "G5",
      inputModelHash: "sha256-old",
      reviewedFix: { commitSha: "a".repeat(40), reviewRef: "pr#42", newInputModelHash: "sha256-new" },
      invalidationFixtures: ["test/cache.test.ts"],
      freshUncachedFullEvidence: {
        receiptSha: "b".repeat(40),
        evaluatedSha: "c".repeat(40),
        uncachedFull: true,
        verdict: "pass",
        executedAt: new Date(AUDIT_NOW_MS + 60_000).toISOString(),
      },
      now: new Date(AUDIT_NOW_MS + 120_000),
    }).ok,
  ).toBe(true);
  expect(inspectCacheQuarantineDoctor({ cwd: repo.root, env: {} }).quarantined).toBe(false);

  expect(
    inspectCacheQuarantineDoctor({ cwd: repo.root, env: { SUPERMAN_LOCKOUTS_PATH: "../escape.json" } }).unreadable,
  ).toContain("safe repo-relative");
  expect(
    inspectCacheQuarantineDoctor({ cwd: repo.root, env: {}, localCache: { ok: false, reason: "no common git dir" } })
      .unreadable,
  ).toBe("no common git dir");
});

test("fresh 48h optimization ledger does not hide contract-scoped critical findings in doctor receipt", async () => {
  const repo = makeDoctorRepo((cfg) => {
    (cfg.affected as Record<string, unknown>).enabled = true;
  });
  writeValidSafetyLedger(repo.root, repo.config, AUDIT_NOW_ISO);

  writeMutationAuditBundle(repo.root, {
    attempts: [acceptedAttempt(AUDIT_NOW_ISO)],
    contractMap: [
      { contract: "core", paths: ["src/index.ts"] },
      { contract: "auth", paths: ["src/auth/**"] },
    ],
    findings: [
      {
        id: "F-AUTH",
        kind: "critical",
        severity: "critical",
        status: "open",
        owner: "br4vesirrobin",
        openedAt: AUDIT_NOW_ISO,
        confirmed: true,
        contracts: ["auth"],
      },
    ],
  });
  const resScoped = await cliRun(["doctor"], {
    cwd: repo.root,
    host: makeFakeDoctorHost(repo.denoBin),
    env: repo.env,
    http: fakeDoctorHttp,
    now: () => AUDIT_NOW_MS,
  });
  expect(resScoped.code).toBe(0);
  const recScoped = JSON.parse(readFileSync(resScoped.receipt as string, "utf8")) as {
    tools: { optimizationSafety?: string; mutationAudit?: string };
    results: { gate: string; status: string; evidence?: { reasons?: string[] } }[];
  };
  expect(recScoped.tools.optimizationSafety).toBe("on");
  expect(recScoped.tools.mutationAudit).toBe("degraded");
  expect(recScoped.results.find((r) => r.gate === "mutation-audit")?.evidence?.reasons?.join(" ")).toContain("F-AUTH");
});

test("mutation-audit enforces 14-day stop, non-resetting failures, triage/owner checks, and recovery", () => {
  const repo = makeDoctorRepo();
  const staleAuditAt = new Date(AUDIT_NOW_MS - 16 * DAY_MS).toISOString();
  const failedAttempt = {
    id: "audit-2",
    sha: AUDIT_SHA,
    completedAt: AUDIT_NOW_ISO,
    status: "failed",
    profile: "broad",
    qualityInputsHash: QUALITY_HASH,
  };
  writeMutationAuditBundle(repo.root, {
    activatedAt: new Date(AUDIT_NOW_MS - 20 * DAY_MS).toISOString(),
    attempts: [acceptedAttempt(staleAuditAt), failedAttempt],
  });
  expect(inspectMutationAuditDoctor({ cwd: repo.root, config: repo.config, nowMs: AUDIT_NOW_MS }).status).toBe(
    "degraded",
  );
  const badOwnerFinding = {
    id: "F-OWN",
    kind: "noncritical-regression",
    severity: "noncritical",
    status: "open",
    owner: "random-user",
    openedAt: new Date(AUDIT_NOW_MS - 5 * DAY_MS).toISOString(),
    confirmed: true,
  };
  writeMutationAuditBundle(repo.root, { attempts: [acceptedAttempt(AUDIT_NOW_ISO)], findings: [badOwnerFinding] });
  expect(inspectMutationAuditDoctor({ cwd: repo.root, config: repo.config, nowMs: AUDIT_NOW_MS }).status).toBe(
    "degraded",
  );
  writeMutationAuditBundle(repo.root, { attempts: [acceptedAttempt(AUDIT_NOW_ISO)], findings: [] });
  expect(inspectMutationAuditDoctor({ cwd: repo.root, config: repo.config, nowMs: AUDIT_NOW_MS }).status).toBe("pass");
});

test("mutation-audit warns on overdue weekly audit and fails closed on corrupt policy files", () => {
  const repo = makeDoctorRepo();
  const overdueWeeklyAt = new Date(AUDIT_NOW_MS - 10 * DAY_MS).toISOString();
  writeMutationAuditBundle(repo.root, {
    activatedAt: new Date(AUDIT_NOW_MS - 12 * DAY_MS).toISOString(),
    attempts: [acceptedAttempt(overdueWeeklyAt)],
    findings: [],
  });
  const weekly = inspectMutationAuditDoctor({ cwd: repo.root, config: repo.config, nowMs: AUDIT_NOW_MS });
  expect(weekly.status).toBe("degraded");
  expect(weekly.reasons).toEqual(["mutation audit: broad audit exceeded 7-calendar-day weekly deadline"]);
  expect(weekly.warning).toContain(
    "mutation audit overdue: mutation audit: broad audit exceeded 7-calendar-day weekly deadline",
  );

  writeFileSync(
    join(repo.root, ".superman", "ci", "broad-audit-state.json"),
    JSON.stringify({ version: 1, ledgerKind: "optimization-safety", state: "on", updatedAt: AUDIT_NOW_ISO }),
  );
  expect(inspectMutationAuditDoctor({ cwd: repo.root, config: repo.config, nowMs: AUDIT_NOW_MS }).status).toBe(
    "degraded",
  );
  rmSync(join(repo.root, ".superman", "ci", "broad-audit-state.json"));
  writeFileSync(join(repo.root, ".superman", "ci", "bootstrap.json"), "{corrupt");
  expect(inspectMutationAuditDoctor({ cwd: repo.root, config: repo.config, nowMs: AUDIT_NOW_MS }).status).toBe(
    "degraded",
  );
});

test("runtime-config doctor check validates pin alignment and records runtimeConfig in receipt while missing Trivy warns", async () => {
  const repo = makeDoctorRepo();
  writeFileSync(join(repo.root, ".superman", "runtime.json"), runtimeTemplate(), "utf8");
  writeFileSync(join(repo.root, ".superman", "deno.json"), denoConfigTemplate(), "utf8");

  const okRes = await cliRun(["doctor"], {
    cwd: repo.root,
    host: makeFakeDoctorHost(repo.denoBin),
    env: repo.env,
    http: fakeDoctorHttp,
    now: () => AUDIT_NOW_MS,
  });
  expect(okRes.code, okRes.stderr).toBe(0);
  const okRec = JSON.parse(readFileSync(okRes.receipt as string, "utf8")) as {
    tools: { runtimeConfig?: { denoVersion: string; config: string } };
    results: { gate: string; status: string }[];
  };
  expect(okRec.tools.runtimeConfig).toEqual({ denoVersion: DENO_VERSION, config: ".superman/deno.json" });
  expect(okRec.results).toContainEqual({ gate: "runtime-config", status: "pass" });

  writeMutationAuditBundle(repo.root, { attempts: [acceptedAttempt(AUDIT_NOW_ISO)], findings: [] });
  const passAuditRes = await cliRun(["doctor"], {
    cwd: repo.root,
    host: makeFakeDoctorHost(repo.denoBin),
    env: repo.env,
    http: fakeDoctorHttp,
    now: () => AUDIT_NOW_MS,
  });
  expect(passAuditRes.code, passAuditRes.stderr).toBe(0);
  const passAuditRec = JSON.parse(readFileSync(passAuditRes.receipt as string, "utf8")) as {
    results: { gate: string; status: string }[];
  };
  expect(passAuditRec.results).toContainEqual(expect.objectContaining({ gate: "mutation-audit", status: "pass" }));

  writeFileSync(join(repo.root, ".superman", "runtime.json"), JSON.stringify({ version: 2 }));
  const badRtRes = await cliRun(["doctor"], {
    cwd: repo.root,
    host: makeFakeDoctorHost(repo.denoBin),
    env: repo.env,
    http: fakeDoctorHttp,
    now: () => AUDIT_NOW_MS,
  });
  expect(badRtRes.code).toBe(1);
  expect(badRtRes.stderr).toContain("version must be 1");
  writeFileSync(join(repo.root, ".superman", "runtime.json"), runtimeTemplate(), "utf8");

  const noTrivy = await cliRun(["doctor"], {
    cwd: repo.root,
    host: makeFakeDoctorHost(repo.denoBin, false),
    env: repo.env,
    http: fakeDoctorHttp,
    now: () => AUDIT_NOW_MS,
  });
  expect(noTrivy.code).toBe(0);
  expect(noTrivy.stdout).toContain("trivy not found; full local pre-PR/CI is blocked");
});

test("inspectRuntimeConfigDoctor forbids -A/--allow-all/permissions.all, checks required flags, missing lock pin, and parent symlinks", () => {
  const dangerousRoot = makeTempDir("superman-runtime-danger-");
  mkdirSync(join(dangerousRoot, ".superman"), { recursive: true });
  writeFileSync(
    join(dangerousRoot, ".superman", "runtime.json"),
    JSON.stringify({
      version: 1,
      deno: { version: DENO_VERSION, channel: "stable", executable: "deno" },
      launch: ["-A", "--allow-all"],
      permissions: { all: true },
      config: "../etc/passwd",
      inputs: ["superman.config.json", ""],
    }),
  );
  const danger = inspectRuntimeConfigDoctor({
    cwd: dangerousRoot,
    lock: {
      version: 1,
      pocock: { repo: "a/b", sha: "0".repeat(40), files: {} },
      overlay: { repo: "a/b", version: "0.1.0", files: {} },
      tools: { node: "26" },
    },
  });
  expect(danger.ok).toBe(false);
  expect(danger.issues.join("\n")).toContain("forbids -A");
  expect(danger.issues.join("\n")).toContain("forbids --allow-all");
  expect(danger.issues.join("\n")).toContain("must include --no-prompt");
  expect(danger.issues.join("\n")).toContain("permissions.all is forbidden");
  expect(danger.issues.join("\n")).toContain("deno pin is missing");
  expect(danger.issues.join("\n")).toContain("config must be a safe repo-relative path");

  const linkRoot = makeTempDir("superman-runtime-parent-link-");
  const outside = makeTempDir("superman-runtime-outside-");
  writeFileSync(join(outside, "runtime.json"), runtimeTemplate());
  symlinkSync(outside, join(linkRoot, ".superman"));
  expect(inspectRuntimeConfigDoctor({ cwd: linkRoot, lock: undefined }).issues.join("\n")).toContain(
    ".superman/runtime.json contains a symlink (.superman)",
  );
});

test("inspectRuntimeConfigDoctor validates version, deno pin/channel/executable, launch, permissions, config file, and inputs", () => {
  const root = makeTempDir("superman-runtime-edges-");
  mkdirSync(join(root, ".superman"), { recursive: true });
  const baseLock = {
    version: 1 as const,
    pocock: { repo: "a/b", sha: "0".repeat(40), files: {} },
    overlay: { repo: "a/b", version: "0.1.0", files: {} },
    tools: { deno: DENO_VERSION, node: "26" },
  };
  writeFileSync(
    join(root, ".superman", "runtime.json"),
    JSON.stringify({
      version: 2,
      deno: { version: "1.0.0", channel: "canary", executable: "" },
      launch: [],
      permissions: "bad",
      config: ".superman/missing.json",
      inputs: ["../escape.json"],
    }),
  );
  const res = inspectRuntimeConfigDoctor({ cwd: root, lock: baseLock });
  expect(res.ok).toBe(false);
  const text = res.issues.join("\n");
  expect(text).toContain("version must be 1");
  expect(text).toContain("disagrees with lock pin");
  expect(text).toContain("deno.channel must be stable");
  expect(text).toContain("deno.executable");
  expect(text).toContain("launch must be a non-empty");
  expect(text).toContain("permissions must be an object");
  expect(text).toContain("config file does not exist");
  expect(text).toContain("inputs must be a non-empty array");

  const ext = makeTempDir("superman-runtime-cfg-link-");
  writeFileSync(join(ext, "deno.json"), "{}");
  symlinkSync(join(ext, "deno.json"), join(root, ".superman", "linked-deno.json"));
  writeFileSync(
    join(root, ".superman", "runtime.json"),
    JSON.stringify({
      version: 1,
      deno: { version: "", channel: "stable", executable: "deno" },
      launch: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
      permissions: {},
      config: ".superman/linked-deno.json",
      inputs: [],
    }),
  );
  const res2 = inspectRuntimeConfigDoctor({ cwd: root, lock: baseLock });
  expect(res2.issues.join("\n")).toContain("deno.version must be");
  expect(res2.issues.join("\n")).toContain("config contains symlink");
  expect(res2.issues.join("\n")).toContain("inputs must be a non-empty");
});

test("doctorAffected handles links-only glob, absent affected, and bare tsrs project without references", async () => {
  const repo = makeDoctorRepo();
  const linksOnly = {
    ...repo.config,
    affected: {
      ...repo.config.affected,
      enabled: false,
      providers: "auto",
      globs: [],
      links: [{ from: "a", to: ["b"] }],
    },
  } as SupermanConfig;
  expect((await inspectAffectedGraphDoctor(repo.root, linksOnly)).globOnly).toBe(true);
  expect(
    (await inspectAffectedGraphDoctor(repo.root, { ...repo.config, affected: undefined } as SupermanConfig)).globOnly,
  ).toBe(false);

  mkdirSync(join(repo.root, "packages", "solo"), { recursive: true });
  writeFileSync(
    join(repo.root, "packages", "solo", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true } }),
  );
  const bareCmd = ["tsrs", "--noEmit", "--project", "packages/solo"];
  const soloStatus = await inspectAffectedGraphDoctor(repo.root, {
    ...repo.config,
    gates: { ...repo.config.gates, typecheck: [bareCmd] },
    affected: {
      ...repo.config.affected,
      enabled: false,
      providers: ["ts"],
      typecheck: {
        mode: "verified-projects",
        projects: [{ id: "solo", root: "packages/solo", match: ["packages/solo/**"], command: bareCmd }],
      },
    },
  } as SupermanConfig);
  expect(soloStatus).toMatchObject({ typecheckMode: "verified-projects", verifiedProjectCount: 1, warning: undefined });
  expect(soloStatus.detail).not.toContain("referenced edges");
});

test("doctorAffected rejects empty id/match, duplicate tsconfig, and reverse parity", async () => {
  const repo = makeDoctorRepo();
  mkdirSync(join(repo.root, "packages", "solo"), { recursive: true });
  writeFileSync(
    join(repo.root, "packages", "solo", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true } }),
  );
  const bareCmd = ["tsrs", "--noEmit", "--project", "packages/solo"];
  const altCmd = ["tsrs", "--noEmit", "-p", "packages/solo/tsconfig.json"];
  const check = async (projects: unknown[], typecheck: unknown = [bareCmd]) =>
    (
      await inspectAffectedGraphDoctor(repo.root, {
        ...repo.config,
        gates: { ...repo.config.gates, typecheck },
        affected: {
          ...repo.config.affected,
          enabled: false,
          providers: ["ts"],
          typecheck: { mode: "verified-projects", projects },
        },
      } as SupermanConfig)
    ).warning;

  expect(await check([{ id: "", root: "packages/solo", match: ["x"], command: bareCmd }])).toContain("empty id");
  expect(await check([{ id: "solo", root: "packages/solo", match: [], command: bareCmd }])).toContain(
    "invalid match globs",
  );
  expect(await check([{ id: "solo", root: "packages/solo", match: ["x"], command: altCmd }], [bareCmd])).toContain(
    "no declared compiler project's command",
  );
  expect(
    await check(
      [
        { id: "solo", root: "packages/solo", match: ["x"], references: ["solo2"], command: bareCmd },
        { id: "solo2", root: "packages/solo", match: ["y"], command: altCmd },
      ],
      [bareCmd, altCmd],
    ),
  ).toContain("both name packages/solo/tsconfig.json");
});

test("doctorAffected rejects missing, pathless, and undeclared tsconfig references", async () => {
  const repo = makeDoctorRepo();
  mkdirSync(join(repo.root, "packages", "solo"), { recursive: true });
  mkdirSync(join(repo.root, "packages", "two"), { recursive: true });
  writeFileSync(
    join(repo.root, "packages", "solo", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true } }),
  );
  writeFileSync(
    join(repo.root, "packages", "two", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true } }),
  );
  const bareCmd = ["tsrs", "--noEmit", "--project", "packages/solo"];
  const twoCmd = ["tsrs", "--noEmit", "-p", "packages/two/tsconfig.json"];
  const check = async (projects: unknown[], typecheck: unknown = [bareCmd]) =>
    (
      await inspectAffectedGraphDoctor(repo.root, {
        ...repo.config,
        gates: { ...repo.config.gates, typecheck },
        affected: {
          ...repo.config.affected,
          enabled: false,
          providers: ["ts"],
          typecheck: { mode: "verified-projects", projects },
        },
      } as SupermanConfig)
    ).warning;

  expect(
    await check(
      [
        { id: "solo", root: "packages/solo", match: ["x"], references: ["two"], command: bareCmd },
        { id: "two", root: "packages/two", match: ["y"], command: twoCmd },
      ],
      [bareCmd, twoCmd],
    ),
  ).toContain("does not reference it");
  writeFileSync(
    join(repo.root, "packages", "solo", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true }, references: [{}] }),
  );
  expect(await check([{ id: "solo", root: "packages/solo", match: ["x"], command: bareCmd }])).toContain(
    "reference without a path",
  );
  writeFileSync(
    join(repo.root, "packages", "solo", "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: "../nope" }] }),
  );
  expect(await check([{ id: "solo", root: "packages/solo", match: ["x"], command: bareCmd }])).toContain(
    "not a declared compiler project",
  );
});

test("doctorAffected covers cache-tier safety triggers, ledger cacheQuarantines, corrupt lockout/profiles files, and lockout symlinks", () => {
  const repo = makeDoctorRepo();
  for (const patch of [
    (c: Record<string, unknown>) =>
      (((c.affected as Record<string, unknown>).cache as Record<string, unknown>).actions = true),
    (c: Record<string, unknown>) =>
      ((
        ((c.affected as Record<string, unknown>).cache as Record<string, unknown>).remote as Record<string, unknown>
      ).url = "https://r2.example.test"),
    (c: Record<string, unknown>) =>
      ((
        ((c.affected as Record<string, unknown>).cache as Record<string, unknown>).remote as Record<string, unknown>
      ).publicKey = "ed25519:abc"),
  ]) {
    const r = makeDoctorRepo(patch);
    expect(
      inspectOptimizationSafetyDoctor({ cwd: r.root, config: r.config, env: {}, now: AUDIT_NOW, activeProviders: [] })
        .configured,
    ).toBe(true);
  }

  expect(
    inspectCacheQuarantineDoctor({
      cwd: repo.root,
      env: {},
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: ["G5"] },
    }),
  ).toMatchObject({ quarantined: true, ledgerCacheQuarantines: 1 });

  writeFileSync(join(repo.root, "bad-lockouts.json"), "{corrupt");
  expect(
    inspectCacheQuarantineDoctor({ cwd: repo.root, env: { SUPERMAN_LOCKOUTS_PATH: "bad-lockouts.json" } }).unreadable,
  ).toBeDefined();

  const ext = makeTempDir("superman-lockout-sym-");
  symlinkSync(ext, join(repo.root, "sym-dir"));
  expect(
    inspectCacheQuarantineDoctor({ cwd: repo.root, env: { SUPERMAN_LOCKOUTS_PATH: "sym-dir/lockouts.json" } })
      .unreadable,
  ).toContain("symlink");

  writeFileSync(join(repo.root, ".superman", "ci", "execution-profiles.json"), "{corrupt");
  expect(inspectMutationAuditDoctor({ cwd: repo.root, config: repo.config, nowMs: AUDIT_NOW_MS }).status).toBe(
    "degraded",
  );
});

test("doctorAffected validates runtime absent/invalid flags and partial launch/inputs arrays", () => {
  const emptyRoot = makeTempDir("superman-rt-absent-");
  expect(inspectRuntimeConfigDoctor({ cwd: emptyRoot, lock: undefined })).toEqual({
    present: false,
    ok: true,
    issues: [],
  });
  mkdirSync(join(emptyRoot, ".superman"), { recursive: true });
  writeFileSync(join(emptyRoot, ".superman", "runtime.json"), "{bad");
  expect(inspectRuntimeConfigDoctor({ cwd: emptyRoot, lock: undefined })).toMatchObject({
    present: true,
    ok: false,
  });
  writeFileSync(
    join(emptyRoot, ".superman", "runtime.json"),
    JSON.stringify({
      version: 1,
      deno: { version: DENO_VERSION, channel: "stable", executable: "deno" },
      launch: ["--no-prompt", ""],
      permissions: {},
      config: "",
      inputs: ["superman.config.json", 42],
    }),
  );
  const partial = inspectRuntimeConfigDoctor({ cwd: emptyRoot, lock: undefined });
  expect(partial.issues.join("\n")).toContain("launch must be a non-empty");
  expect(partial.issues.join("\n")).toContain("config must be a safe repo-relative path");
  expect(partial.issues.join("\n")).toContain("inputs must be a non-empty");
});

test("doctorAffected validates composite child override, partial match globs, argv edges, and unrun project parity", async () => {
  const repo = makeDoctorRepo();
  mkdirSync(join(repo.root, "packages", "c"), { recursive: true });
  writeFileSync(join(repo.root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { composite: true } }));
  writeFileSync(
    join(repo.root, "packages", "c", "tsconfig.json"),
    JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { composite: false } }),
  );
  const cCmd = ["tsrs", "--noEmit", "-p", "packages/c/tsconfig.json"];
  const check = async (projects: unknown[], typecheck: unknown = [cCmd]) =>
    (
      await inspectAffectedGraphDoctor(repo.root, {
        ...repo.config,
        gates: { ...repo.config.gates, typecheck },
        affected: {
          ...repo.config.affected,
          enabled: false,
          providers: ["ts"],
          typecheck: { mode: "verified-projects", projects },
        },
      } as SupermanConfig)
    ).warning;

  expect(
    await check([
      { id: "c", root: "packages/c", match: ["packages/c/**"], inputs: ["tsconfig.base.json"], command: cCmd },
    ]),
  ).toContain("compilerOptions.composite: true");
  expect(await check([{ id: "c", root: "packages/c", match: ["packages/c/**", ""], command: cCmd }])).toContain(
    "invalid match globs",
  );
  for (const badCmd of [
    ["tsrs", "--noEmit", "-p"],
    ["npx", "tsrs", "--noEmit", "-p", "packages/c/tsconfig.json"],
    ["tsrs", "--emit", "-p", "packages/c/tsconfig.json"],
    ["tsrs", "--noEmit", "-x", "packages/c/tsconfig.json"],
  ]) {
    expect(
      await check([{ id: "c", root: "packages/c", match: ["packages/c/**"], command: badCmd }], [badCmd]),
    ).toContain("tsrs --noEmit");
  }
  expect(
    await check(
      [
        { id: "c", root: "packages/c", match: ["packages/c/**"], command: cCmd },
        {
          id: "d",
          root: "packages/d",
          match: ["packages/d/**"],
          command: ["tsrs", "--noEmit", "-p", "packages/d/tsconfig.json"],
        },
      ],
      [cCmd],
    ),
  ).toContain("never runs compiler project d's command");
});

test("doctorAffected covers empty providers array, non-glob provider with globs, and lockout error flags", async () => {
  const repo = makeDoctorRepo();
  const emptyProviders = {
    ...repo.config,
    affected: { ...repo.config.affected, enabled: false, providers: [], globs: [] },
  } as unknown as SupermanConfig;
  expect((await inspectAffectedGraphDoctor(repo.root, emptyProviders)).globOnly).toBe(false);

  const tsWithGlobs = {
    ...repo.config,
    affected: {
      ...repo.config.affected,
      enabled: false,
      providers: ["ts"],
      globs: [{ match: "src/**", target: "all", test: ["t"] }],
    },
  } as SupermanConfig;
  expect((await inspectAffectedGraphDoctor(repo.root, tsWithGlobs)).globOnly).toBe(false);

  expect(
    inspectCacheQuarantineDoctor({
      cwd: repo.root,
      env: { SUPERMAN_LOCKOUTS_PATH: "../esc.json" },
    }).quarantined,
  ).toBe(true);
  writeFileSync(join(repo.root, "bad.json"), "{bad");
  expect(
    inspectCacheQuarantineDoctor({
      cwd: repo.root,
      env: { SUPERMAN_LOCKOUTS_PATH: "bad.json" },
    }).quarantined,
  ).toBe(true);
});

test("detectInitProviders detects canonical order, cabal-only repos, and ignores non-file markers", () => {
  const empty = makeTempDir("superman-det-empty-");
  expect(detectInitProviders(empty)).toBe("auto");
  expect(detectInitProviders(join(empty, "missing"))).toBe("auto");

  const all = makeTempDir("superman-det-all-");
  mkdirSync(join(all, ".moon"), { recursive: true });
  for (const rel of [
    ".moon/workspace.yml",
    "nx.json",
    "turbo.json",
    "tsconfig.json",
    "package.json",
    "Cargo.toml",
    "mix.exs",
    "Demo.slnx",
    "pyproject.toml",
    "cabal.project",
    "demo.cabal",
  ]) {
    writeFileSync(join(all, rel), "");
  }
  expect(detectInitProviders(all)).toEqual([
    "moon",
    "nx",
    "turbo",
    "ts",
    "rust",
    "elixir",
    "csharp",
    "python",
    "haskell",
  ]);

  const cabalOnly = makeTempDir("superman-det-cabal-");
  writeFileSync(join(cabalOnly, "demo.cabal"), "");
  expect(detectInitProviders(cabalOnly)).toEqual(["haskell"]);

  const dirsOnly = makeTempDir("superman-det-dirs-");
  mkdirSync(join(dirsOnly, "Cargo.toml"), { recursive: true });
  mkdirSync(join(dirsOnly, "dir.cabal"), { recursive: true });
  mkdirSync(join(dirsOnly, "Demo.sln"), { recursive: true });
  writeFileSync(join(dirsOnly, ".cabal-ignored"), "");
  writeFileSync(join(dirsOnly, "Demo.sln.bak"), "");
  expect(detectInitProviders(dirsOnly)).toBe("auto");
});

test("detectInitProviders orders nested TS before rust/elixir and enforces depth and unreadable subdir limits", () => {
  const nxRust = makeTempDir("superman-det-nx-rust-");
  writeFileSync(join(nxRust, "nx.json"), "{}");
  writeFileSync(join(nxRust, "Cargo.toml"), "");
  mkdirSync(join(nxRust, "apps", "web"), { recursive: true });
  writeFileSync(join(nxRust, "apps", "web", "package.json"), "{}");
  expect(detectInitProviders(nxRust)).toEqual(["nx", "ts", "rust"]);

  const nxElixir = makeTempDir("superman-det-nx-ex-");
  writeFileSync(join(nxElixir, "nx.json"), "{}");
  writeFileSync(join(nxElixir, "mix.exs"), "");
  mkdirSync(join(nxElixir, "web"), { recursive: true });
  writeFileSync(join(nxElixir, "web", "tsconfig.json"), "{}");
  expect(detectInitProviders(nxElixir)).toEqual(["nx", "ts", "elixir"]);

  const rustNested = makeTempDir("superman-det-rust-only-");
  writeFileSync(join(rustNested, "Cargo.toml"), "");
  mkdirSync(join(rustNested, "web"), { recursive: true });
  writeFileSync(join(rustNested, "web", "package.json"), "{}");
  expect(detectInitProviders(rustNested)).toEqual(["ts", "rust"]);

  const nxNested = makeTempDir("superman-det-nx-only-");
  writeFileSync(join(nxNested, "nx.json"), "{}");
  mkdirSync(join(nxNested, "web"), { recursive: true });
  writeFileSync(join(nxNested, "web", "package.json"), "{}");
  expect(detectInitProviders(nxNested)).toEqual(["nx", "ts"]);

  const depth4 = makeTempDir("superman-det-d4-");
  mkdirSync(join(depth4, "a", "b", "c", "d"), { recursive: true });
  writeFileSync(join(depth4, "a", "b", "c", "d", "package.json"), "{}");
  expect(detectInitProviders(depth4)).toEqual(["ts"]);

  const depth5 = makeTempDir("superman-det-d5-");
  mkdirSync(join(depth5, "a", "b", "c", "d", "e"), { recursive: true });
  writeFileSync(join(depth5, "a", "b", "c", "d", "e", "package.json"), "{}");
  mkdirSync(join(depth5, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(depth5, "node_modules", "pkg", "package.json"), "{}");
  const locked = join(depth5, "locked");
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0o000);
  try {
    expect(detectInitProviders(depth5)).toBe("auto");
  } finally {
    chmodSync(locked, 0o755);
  }
});

test("inspectAffectedGraphDoctor checks root tsconfig beside outputs and skips unreadable sibling directories", async () => {
  const repo = makeDoctorRepo();
  const rootCmd = ["tsrs", "--noEmit", "-p", "tsconfig.json"];
  writeFileSync(
    join(repo.root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**"] }),
  );
  const cfg = {
    ...repo.config,
    gates: { ...repo.config.gates, typecheck: [rootCmd] },
    affected: {
      ...repo.config.affected,
      enabled: false,
      providers: ["ts"],
      typecheck: {
        mode: "verified-projects",
        projects: [{ id: "root", root: "src", match: ["src/**"], inputs: ["tsconfig.json"], command: rootCmd }],
      },
    },
  } as SupermanConfig;

  writeFileSync(join(repo.root, "src", "main.d.ts"), "export {};\n");
  expect((await inspectAffectedGraphDoctor(repo.root, cfg)).warning).toContain("beside its sources");
  rmSync(join(repo.root, "src", "main.d.ts"));

  writeFileSync(join(repo.root, "tsconfig.tsbuildinfo"), "{}");
  expect((await inspectAffectedGraphDoctor(repo.root, cfg)).warning).toContain("beside its sources");
  rmSync(join(repo.root, "tsconfig.tsbuildinfo"));

  const locked = join(repo.root, "locked-sibling");
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0o000);
  try {
    expect((await inspectAffectedGraphDoctor(repo.root, cfg)).warning).toBeUndefined();
  } finally {
    chmodSync(locked, 0o755);
  }
});

test("readConfinedTextFile blocks outside extends, symlinked extends, and enforces 1 MiB tsconfig size boundary", async () => {
  const outer = makeTempDir("superman-confined-outer-");
  const inner = join(outer, "repo");
  mkdirSync(join(inner, "packages", "a", "src"), { recursive: true });
  writeFileSync(join(outer, "outside.json"), JSON.stringify({ compilerOptions: { composite: true } }));
  const baseCfg = makeDoctorRepo().config;
  const aCmd = ["tsrs", "--noEmit", "-p", "packages/a/tsconfig.json"];
  const runCheck = async (inputs?: string[]) =>
    (
      await inspectAffectedGraphDoctor(inner, {
        ...baseCfg,
        gates: { ...baseCfg.gates, typecheck: [aCmd] },
        affected: {
          ...baseCfg.affected,
          enabled: false,
          providers: ["ts"],
          typecheck: {
            mode: "verified-projects",
            projects: [{ id: "a", root: "packages/a", match: ["packages/a/**"], inputs, command: aCmd }],
          },
        },
      } as SupermanConfig)
    ).warning;

  writeFileSync(join(inner, "packages", "a", "tsconfig.json"), JSON.stringify({ extends: "../../../outside.json" }));
  expect(await runCheck(["../outside.json"])).toContain("cannot read ../outside.json");

  const symTarget = makeTempDir("superman-confined-sym-");
  writeFileSync(join(symTarget, "base.json"), JSON.stringify({ compilerOptions: { composite: true } }));
  symlinkSync(symTarget, join(inner, "sym-dir"));
  writeFileSync(join(inner, "packages", "a", "tsconfig.json"), JSON.stringify({ extends: "../../sym-dir/base.json" }));
  expect(await runCheck(["sym-dir/base.json"])).toContain("cannot read sym-dir/base.json");

  const baseJson = JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**"] });
  writeFileSync(join(inner, "packages", "a", "tsconfig.json"), baseJson.padEnd(1_048_576, " "));
  expect(await runCheck()).toBeUndefined();
  writeFileSync(join(inner, "packages", "a", "tsconfig.json"), baseJson.padEnd(1_048_577, " "));
  expect(await runCheck()).toContain("cannot read packages/a/tsconfig.json");
});

test("loadDiskPolicyJson enforces regular file, object JSON, 1 MiB boundary, control chars, and unreadable parent", () => {
  const root = makeTempDir("superman-policy-edges-");
  mkdirSync(join(root, ".superman", "runtime.json"), { recursive: true });
  expect(inspectRuntimeConfigDoctor({ cwd: root, lock: undefined }).issues.join("\n")).toContain(
    "must be a regular file",
  );
  rmSync(join(root, ".superman", "runtime.json"), { recursive: true });

  writeFileSync(join(root, ".superman", "runtime.json"), "[]");
  expect(inspectRuntimeConfigDoctor({ cwd: root, lock: undefined }).issues.join("\n")).toContain(
    "must be a JSON object",
  );

  writeFileSync(join(root, ".superman", "deno.json"), denoConfigTemplate());
  const validRuntime = runtimeTemplate();
  writeFileSync(join(root, ".superman", "runtime.json"), validRuntime.padEnd(1_048_576, " "));
  expect(inspectRuntimeConfigDoctor({ cwd: root, lock: undefined }).ok).toBe(true);
  writeFileSync(join(root, ".superman", "runtime.json"), validRuntime.padEnd(1_048_577, " "));
  expect(inspectRuntimeConfigDoctor({ cwd: root, lock: undefined }).issues.join("\n")).toContain(
    "exceeds maximum size limit",
  );

  const parsed = JSON.parse(validRuntime) as Record<string, unknown>;
  (parsed.deno as Record<string, unknown>).version = `${DENO_VERSION}\n`;
  writeFileSync(join(root, ".superman", "runtime.json"), JSON.stringify(parsed));
  expect(inspectRuntimeConfigDoctor({ cwd: root, lock: undefined }).issues.join("\n")).toContain(
    "deno.version must be",
  );

  const lockedCfg = join(root, "locked-cfg");
  mkdirSync(lockedCfg, { recursive: true });
  const parsed2 = JSON.parse(validRuntime) as Record<string, unknown>;
  parsed2.config = "locked-cfg/deno.json";
  writeFileSync(join(root, ".superman", "runtime.json"), JSON.stringify(parsed2));
  chmodSync(lockedCfg, 0o000);
  try {
    expect(inspectRuntimeConfigDoctor({ cwd: root, lock: undefined }).issues.join("\n")).toContain(
      "config cannot be inspected: locked-cfg/deno.json",
    );
  } finally {
    chmodSync(lockedCfg, 0o755);
  }

  chmodSync(join(root, ".superman"), 0o000);
  try {
    expect(inspectRuntimeConfigDoctor({ cwd: root, lock: undefined }).issues.join("\n")).toContain(
      ".superman/runtime.json is unreadable",
    );
  } finally {
    chmodSync(join(root, ".superman"), 0o755);
  }
});

test("inspectAffectedGraphDoctor distinguishes auto with detected provider, explicit providers, and empty globs", async () => {
  const repo = makeDoctorRepo((cfg) => {
    (cfg.affected as Record<string, unknown>).providers = "auto";
    (cfg.affected as Record<string, unknown>).globs = [{ match: "src/**", target: "all", test: ["t"] }];
  });
  writeFileSync(join(repo.root, "tsconfig.json"), "{}");
  const autoDetected = await inspectAffectedGraphDoctor(repo.root, repo.config);
  expect(autoDetected).toMatchObject({ globOnly: false, activeProviders: ["ts"] });
  expect(autoDetected.detail).toContain("providers=ts");
  expect(autoDetected.detail).toContain("no verified compiler projects declared");

  rmSync(join(repo.root, "tsconfig.json"));
  const explicitTs = await inspectAffectedGraphDoctor(repo.root, {
    ...repo.config,
    affected: { ...repo.config.affected, providers: ["ts"] },
  } as SupermanConfig);
  expect(explicitTs).toMatchObject({ globOnly: false, activeProviders: ["ts"] });
  expect(explicitTs.detail).toContain("providers=ts");

  const emptyWithGlobs = await inspectAffectedGraphDoctor(repo.root, {
    ...repo.config,
    affected: { ...repo.config.affected, providers: [] },
  } as unknown as SupermanConfig);
  expect(emptyWithGlobs).toMatchObject({ globOnly: false, activeProviders: [] });
  expect(emptyWithGlobs.detail).toContain("auto (none detected)");

  const undefGlobs = await inspectAffectedGraphDoctor(repo.root, {
    ...repo.config,
    affected: { ...repo.config.affected, providers: "auto", globs: undefined, links: undefined },
  } as SupermanConfig);
  expect(undefGlobs.globOnly).toBe(false);
});

test("optimization safety and quarantine cover present-when-off and unreadable directories", () => {
  const repo = makeDoctorRepo();
  mkdirSync(join(repo.root, ".superman-ci"), { recursive: true });
  writeFileSync(join(repo.root, ".superman-ci", "safety-ledger.json"), "{}");
  const presentWhenOff = inspectOptimizationSafetyDoctor({
    cwd: repo.root,
    config: repo.config,
    env: {},
    now: AUDIT_NOW,
    activeProviders: [],
  });
  expect(presentWhenOff.configured).toBe(true);
  expect(presentWhenOff.state).toBe("untrustworthy");

  chmodSync(join(repo.root, ".superman-ci"), 0o000);
  try {
    const unreadableLedger = inspectOptimizationSafetyDoctor({
      cwd: repo.root,
      config: repo.config,
      env: {},
      now: AUDIT_NOW,
      activeProviders: [],
    });
    expect(unreadableLedger.state).toBe("untrustworthy");
    expect(unreadableLedger.detail).toContain("unreadable");
  } finally {
    chmodSync(join(repo.root, ".superman-ci"), 0o755);
  }

  const lockedLockout = join(repo.root, "locked-lockout");
  mkdirSync(lockedLockout, { recursive: true });
  chmodSync(lockedLockout, 0o000);
  try {
    const unreadableLockout = inspectCacheQuarantineDoctor({
      cwd: repo.root,
      env: { SUPERMAN_LOCKOUTS_PATH: "locked-lockout/lockouts.json" },
    });
    expect(unreadableLockout.quarantined).toBe(true);
    expect(unreadableLockout.unreadable).toBe("cannot inspect stale-pass lockout path");
  } finally {
    chmodSync(lockedLockout, 0o755);
  }
});

test("doctor receipt preserves non-zero selectionMissRate from signed safety ledger", async () => {
  const keys = makeEd25519Keys();
  const missRepo = makeDoctorRepo((cfg) => {
    (cfg.affected as Record<string, unknown>).enabled = true;
    ((cfg.affected as Record<string, unknown>).cache as Record<string, unknown>).remote = {
      url: "https://r2.example.test/bucket",
      bucketPrefix: "superman",
      publicKey: keys.publicKeyPem,
    };
  });
  writeSignedLedger(missRepo.root, missRepo.config, keys, { selectionMissRate: 0.04 });
  const missOptions = {
    cwd: missRepo.root,
    host: makeFakeDoctorHost(missRepo.denoBin),
    env: missRepo.env,
    http: fakeDoctorHttp,
    now: () => AUDIT_NOW_MS,
    latestTrustedAudit: makeLatestTrustedAudit(),
  };
  const missRes = await runDoctor(missOptions);
  expect(missRes.code, missRes.stderr).toBe(0);
  const missRec = JSON.parse(readFileSync(missRes.receipt as string, "utf8")) as {
    results: { gate: string; evidence?: Record<string, unknown> }[];
  };
  expect(missRec.results).toContainEqual(
    expect.objectContaining({
      gate: "optimization-safety",
      evidence: expect.objectContaining({ selectionMissRate: 0.04 }),
    }),
  );
});

test("evaluateMutationAudit omits warnings on fresh pass and emits exact warning text when weekly overdue", () => {
  const baseBundle = (completedAt: string, activatedAt: string) => ({
    bootstrap: {
      status: "ok" as const,
      source: "forge" as const,
      data: { version: 1, policyInputs: [], tools: { stryker: "10.1.1" }, stages: {}, delegations: {} },
    },
    toolAssets: { status: "absent" as const },
    executionProfiles: {
      status: "ok" as const,
      source: "forge" as const,
      data: { version: 1, profiles: [{ id: "linux-x64-primary", platform: "linux-x64" }] },
    },
    coverage: { status: "absent" as const },
    broadAuditState: {
      status: "ok" as const,
      source: "forge" as const,
      data: {
        version: 1,
        activatedAt,
        expectedQualityInputsHash: QUALITY_HASH,
        attempts: [acceptedAttempt(completedAt)],
        findings: [],
      },
    },
  });
  const fresh = evaluateMutationAudit({
    bundle: baseBundle(AUDIT_NOW_ISO, new Date(AUDIT_NOW_MS - 10 * DAY_MS).toISOString()),
    approvers: ["br4vesirrobin"],
    nowMs: AUDIT_NOW_MS,
    changedFiles: [],
  });
  expect(fresh).toStrictEqual({ status: "pass", reasons: [] });

  const overdue = evaluateMutationAudit({
    bundle: baseBundle(
      new Date(AUDIT_NOW_MS - 10 * DAY_MS).toISOString(),
      new Date(AUDIT_NOW_MS - 12 * DAY_MS).toISOString(),
    ),
    approvers: ["br4vesirrobin"],
    nowMs: AUDIT_NOW_MS,
    changedFiles: [],
  });
  expect(overdue).toStrictEqual({
    status: "pass",
    reasons: [],
    warnings: ["mutation audit: broad audit exceeded 7-calendar-day weekly deadline"],
  });
});
