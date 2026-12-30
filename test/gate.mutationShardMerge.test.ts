import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { type RunResult, run } from "../src/cli.ts";
import { canonicalProfileHash, type ExecutionProfile } from "../src/gates/executionProfiles.ts";
import {
  type MutationShardPartition,
  partitionMutationCorpus,
  SLOW_SHARD_JOB_CAP_MS,
  SLOW_SHARD_STRYKER_MS,
} from "../src/gates/mutationShard.ts";
import { MAX_EXPECTED_SHARDS, MAX_SHARD_RECEIPT_BYTES, runSlowMerge } from "../src/gates/mutationShardMerge.ts";
import { configTemplate } from "../src/templates/config.ts";
import { responderHost } from "./support/execHost.ts";
import {
  CRITICAL_CASES,
  cleanupMutationShardMergeFixtures,
  cloneCachedGitRepo,
  directGitBinary,
  execFixtureGit,
  executionIdentityOf,
  expectSchemaValid,
  FIXED_NOW_MS,
  GIT_ENV,
  getOrBuildGitTemplate,
  type ProfileFixture,
  qualityShard,
  RUNTIME_BIN_SHA,
  RUNTIME_CONFIG_SHA,
  readCommittedHead,
  registerFakeGitPassthrough,
  rememberingGitHost,
  runtimeIdentityOf,
  type ShardCounts,
  setNested,
  tempDirs,
  toolAssetsDocument,
  writeFile,
} from "./support/mutationShardMergeFixtures.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

afterAll(() => {
  cleanupMutationShardMergeFixtures();
});

const SLOW_TOOL_PINS: Record<string, string> = {
  node: "26",
  pnpm: "12.29.0",
  archgate: "0.63.0",
  tsrs: "7.1.0-rc.4",
  typescript: "5.9.3",
  biome: "2.6.11",
  vitest: "5.1.2",
  coverageV8: "5.1.2",
  c8: "12.0.0",
  knip: "6.56.0",
  jscpd: "5.4.3",
  stryker: "10.1.1",
  trivy: "0.77.0",
};

const SLOW_SHARD_TOOLS: Record<string, string> = {
  superman: "0.1.0",
  deno: "2.9.9",
  node: "v26.14.0",
  pnpm: SLOW_TOOL_PINS.pnpm as string,
  archgate: SLOW_TOOL_PINS.archgate as string,
  tsrs: SLOW_TOOL_PINS.tsrs as string,
  typescript: SLOW_TOOL_PINS.typescript as string,
  biome: SLOW_TOOL_PINS.biome as string,
  vitest: SLOW_TOOL_PINS.vitest as string,
  coverageV8: SLOW_TOOL_PINS.coverageV8 as string,
  c8: SLOW_TOOL_PINS.c8 as string,
  knip: SLOW_TOOL_PINS.knip as string,
  jscpd: SLOW_TOOL_PINS.jscpd as string,
  stryker: SLOW_TOOL_PINS.stryker as string,
};

const SLOW_PROPOSED_SOURCES: Record<string, string> = {
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": "export const b = 2;\n",
  "src/c.ts": "export const c = 3;\n",
  "src/d.ts": "export const d = 4;\n",
};

const SLOW_TIGHTENING_BEFORE: Record<string, string> = {
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": "export const b = 2;\nexport const keep = 0;\n",
  "src/c.ts": "export const c = 3;\n",
  "src/d.ts": "export const d = 4;\n",
};

const SLOW_TIGHTENING_AFTER: Record<string, string> = {
  "src/a.ts": "export const a = 1;\nexport const aaa = 2;\n",
  "src/b.ts": "export const keep = 0;\n",
  "src/c.ts": "export const c = 3;\n",
  "src/d.ts": "export const d = 4;\n",
  "src/new.ts": "export const n = 5;\n",
};

function slowRuntimeLeg(): "darwin-arm64" | "linux-x64" | "linux-arm64" {
  const leg = `${process.platform}-${process.arch}`;
  if (leg === "darwin-arm64" || leg === "linux-x64" || leg === "linux-arm64") return leg;
  throw new Error(`unsupported test runtime platform ${leg}`);
}

function makeSlowProfile(leg: "darwin-arm64" | "linux-x64" | "linux-arm64", k: number): ProfileFixture {
  const platform = leg === "darwin-arm64" ? "macos-arm64" : leg;
  const os = leg === "darwin-arm64" ? "macos" : "linux";
  const arch = leg === "linux-x64" ? "x64" : "arm64";
  const runsOn =
    leg === "darwin-arm64"
      ? ["self-hosted", "macOS", "ARM64"]
      : leg === "linux-x64"
        ? ["self-hosted", "Linux", "X64"]
        : ["self-hosted", "Linux", "ARM64"];
  const runnerId = leg === "darwin-arm64" ? 501 : leg === "linux-x64" ? 502 : 503;
  const runnerName = `runner-${leg}`;
  const jobs = ["g6-slow", ...Array.from({ length: k }, (_, index) => `g6-slow-shard (${String(index)})`)];
  const base: Omit<ExecutionProfile, "profileHash"> = {
    id: `slow-${leg}`,
    platform,
    runnerGroup: "default",
    runsOn,
    trustProfile: "slow-shard",
    available: true,
    environmentKind: "existing-native",
    jobs,
    os,
    arch,
    runnerGroupId: 1,
    approvedRunners: [{ id: runnerId, name: runnerName }],
    nativeInventory: {
      recordedAt: "2026-12-20T00:00:00Z",
      host: `fixture-${leg}`,
      runnerVersion: "2.334.0",
    },
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
  };
  return { profile: { ...base, profileHash: canonicalProfileHash(base) }, runnerId, runnerName };
}

function slowShardRuntimeIdentity(leg: "darwin-arm64" | "linux-x64" | "linux-arm64"): Record<string, unknown> {
  return {
    host: "deno",
    version: "2.9.9",
    denoVersion: "2.9.9",
    channel: "stable",
    form: "source",
    standalone: false,
    v8: "14.2.231.9",
    typescript: "5.9.2",
    mainModule: "file:///repo/src/main.ts",
    execPath: "/opt/superman/bin/deno",
    executableSha256: RUNTIME_BIN_SHA[leg],
    nodeHost: { version: "v26.14.0", nodeDenoGlobal: "undefined" },
    digests: { "runtime-config": RUNTIME_CONFIG_SHA },
    launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
  };
}

function slowShardCounts(): ShardCounts {
  return {
    Killed: 8,
    Survived: 1,
    NoCoverage: 1,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 10,
  };
}

function slowQualityHash(files: Record<string, string>, bootstrap: Record<string, unknown>): string {
  const allTracked = new Set(Object.keys(files));
  const fixedInputs = [
    ".superman/ci/bootstrap.json",
    "pnpm-lock.yaml",
    ".npmrc",
    ".jscpd.json",
    "stryker.config.json",
    "vitest.config.ts",
    "tsconfig.json",
  ];
  const policies = new Set<string>();
  for (const path of fixedInputs) if (allTracked.has(path)) policies.add(path);
  for (const path of allTracked) {
    const base = path.split("/").at(-1);
    if (base === ".gitignore" || base === ".ignore") policies.add(path);
  }
  const rawInputs = Array.isArray(bootstrap.policyInputs)
    ? bootstrap.policyInputs.filter((entry): entry is string => typeof entry === "string")
    : [];
  for (const path of rawInputs) {
    if (path !== "superman.ratchet.json") policies.add(path);
  }
  const excludedTools = new Set(["knip", "c8", "trivy"]);
  const excludedBootstrapKeys = new Set(["stages", "requiredChecks", "declarations", "delegations", "broadAudit"]);
  const projectFileForV4 = (path: string, text: string): string => {
    if (path === ".superman/ci/bootstrap.json") {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (excludedBootstrapKeys.has(key)) continue;
        if (key === "tools" && value && typeof value === "object" && !Array.isArray(value)) {
          out[key] = Object.fromEntries(
            Object.entries(value as Record<string, unknown>).filter(([tk]) => !excludedTools.has(tk)),
          );
        } else if (key === "quality" && value && typeof value === "object" && !Array.isArray(value)) {
          const q = value as Record<string, unknown>;
          const m =
            q.mutation && typeof q.mutation === "object" && !Array.isArray(q.mutation)
              ? (q.mutation as Record<string, unknown>)
              : undefined;
          out[key] =
            m && Object.hasOwn(m, "concurrency")
              ? { ...q, mutation: Object.fromEntries(Object.entries(m).filter(([mk]) => mk !== "concurrency")) }
              : q;
        } else {
          out[key] = value;
        }
      }
      return JSON.stringify(out);
    }
    if (path === "stryker.config.json") {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      return JSON.stringify(Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== "timeoutFactor")));
    }
    return text;
  };
  const identities = [...policies]
    .sort()
    .filter((path) => path !== "knip.json" && path !== ".superman/ci/mutation-dispositions.json")
    .map((path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`missing test policy input ${path}`);
      const bytes = Buffer.from(projectFileForV4(path, text), "utf8");
      const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      return [path, `100644 blob ${oid}\t${path}\0`];
    });
  const quality = (bootstrap.quality ?? {}) as Record<string, unknown>;
  const mutation = (quality.mutation ?? {}) as Record<string, unknown>;
  const duplication = (quality.duplication ?? {}) as Record<string, unknown>;
  const rawTools = (bootstrap.tools ?? {}) as Record<string, unknown>;
  const tools = Object.fromEntries(
    Object.entries(rawTools).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && !excludedTools.has(entry[0]),
    ),
  );
  const rawCritical = Array.isArray(mutation.critical) ? mutation.critical : [];
  const critical = rawCritical.map((entry) => {
    const item = entry as Record<string, unknown>;
    return { id: item.id, module: item.module, case: item.case, runner: item.runner };
  });
  const scope = mutation.scope as string[];
  return createHash("sha256")
    .update(
      JSON.stringify({
        schema: "superman.bootstrap-quality/4",
        tools,
        policies: identities,
        scopes: {
          duplication: [typeof duplication.corpus === "string" ? duplication.corpus : "src/**/*.ts"],
          mutation: scope,
          pullRequest: (mutation.pullRequestScope as string[] | undefined) ?? scope,
          pullRequestSelection: (mutation.pullRequestSelection as string | undefined) ?? "changed-files",
        },
        execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
        critical,
      }),
    )
    .digest("hex");
}

type SlowScenario = "proposed" | "init" | "tightening";

type SlowFixture = {
  cwd: string;
  shardsDir: string;
  k: number;
  sha: string;
  headSha: string;
  baseSha: string;
  branch: string;
  prKind: "spec" | "ticket" | "chore";
  scenario: SlowScenario;
  mode: "proposed" | "tightening";
  hash: string;
  scopeFiles: string[];
  sizes: Map<string, number>;
  partition: MutationShardPartition;
  profiles: Record<string, ProfileFixture>;
  env: Record<string, string | undefined>;
  expectedChanged: string[];
  expectedAdded: string[];
  receipts: Record<string, unknown>[];
};

type SlowFixtureOptions = {
  k?: number;
  scenario?: SlowScenario;
  branch?: string;
  baseRatchetScore?: number;
  candidateRatchetScore?: number;
  includeDecision?: boolean;
  sameRatchet?: boolean;
  sourcesBefore?: Record<string, string>;
  sourcesAfter?: Record<string, string>;
  expectedChanged?: string[];
  expectedAdded?: string[];
  ci?: boolean;
  critical?: Array<{ id: string; module: string; case: string; runner: string }>;
  sharedOverrides?: Record<string, string | null>;
  scopePatterns?: string[];
  pullRequestScopePatterns?: string[];
};

type SlowRepoCommits = { baseSha: string; headSha: string; sha: string };

function buildSlowBaseTemplate(baseFiles: Record<string, string>): { dir: string; meta: string } {
  const baseKey = JSON.stringify({ kind: "slow-merge-base", files: Object.entries(baseFiles).sort() });
  return getOrBuildGitTemplate(baseKey, (dir) => {
    execFixtureGit(dir, ["init", "-b", "main"]);
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    writeFileSync(join(dir, ".git", "info", "exclude"), ".superman-ci/\n", "utf8");
    for (const [rel, content] of Object.entries(baseFiles)) writeFile(dir, rel, content);
    execFixtureGit(dir, ["add", "-A"]);
    execFixtureGit(dir, ["commit", "-m", "base"]);
    return readCommittedHead(dir);
  });
}

function commitSlowCandidateFiles(
  dir: string,
  baseFiles: Record<string, string>,
  candidateFiles: Record<string, string>,
): void {
  let treeChanged = false;
  let addedOrRemoved = false;
  for (const rel of Object.keys(baseFiles)) {
    if (!Object.hasOwn(candidateFiles, rel)) {
      rmSync(join(dir, rel), { force: true });
      treeChanged = true;
      addedOrRemoved = true;
    }
  }
  for (const [rel, content] of Object.entries(candidateFiles)) {
    if (!Object.hasOwn(baseFiles, rel)) addedOrRemoved = true;
    if (baseFiles[rel] !== content) {
      writeFile(dir, rel, content);
      treeChanged = true;
    }
  }
  if (treeChanged && !addedOrRemoved) {
    execFixtureGit(dir, ["commit", "-a", "-m", "candidate"]);
    return;
  }
  if (treeChanged) execFixtureGit(dir, ["add", "-A"]);
  execFixtureGit(dir, ["commit", "--allow-empty", "-m", "candidate"]);
}

function cloneSlowRepo(
  branch: string,
  ci: boolean,
  baseFiles: Record<string, string>,
  candidateFiles: Record<string, string>,
): { cwd: string; commits: SlowRepoCommits } {
  const fullKey = JSON.stringify({
    kind: "slow-merge-repo",
    branch,
    ci,
    base: Object.entries(baseFiles).sort(),
    candidate: Object.entries(candidateFiles).sort(),
  });
  const cloned = cloneCachedGitRepo("superman-slow-merge-", fullKey, (dir) => {
    const baseTpl = buildSlowBaseTemplate(baseFiles);
    cpSync(baseTpl.dir, dir, { recursive: true });
    if (branch !== "main") execFixtureGit(dir, ["checkout", "-b", branch]);
    commitSlowCandidateFiles(dir, baseFiles, candidateFiles);
    const headSha = readCommittedHead(dir);
    let sha = headSha;
    if (ci) {
      execFixtureGit(dir, ["checkout", "main"]);
      execFixtureGit(dir, ["merge", "--no-ff", "--no-edit", branch]);
      sha = readCommittedHead(dir);
    }
    return { baseSha: baseTpl.meta, headSha, sha };
  });
  return { cwd: cloned.cwd, commits: cloned.meta };
}

function setupSlowFixture(options?: SlowFixtureOptions): SlowFixture {
  const k = options?.k ?? 2;
  const scenario = options?.scenario ?? "proposed";
  const branch = options?.branch ?? (scenario === "tightening" ? "ticket/slow-104" : "spec/slow-104");
  const sourcesBefore =
    options?.sourcesBefore ?? (scenario === "tightening" ? SLOW_TIGHTENING_BEFORE : SLOW_PROPOSED_SOURCES);
  const sourcesAfter =
    options?.sourcesAfter ?? (scenario === "tightening" ? SLOW_TIGHTENING_AFTER : SLOW_PROPOSED_SOURCES);
  const shardsDir = mkdtempSync(join(tmpdir(), "superman-slow-shards-"));
  tempDirs.push(shardsDir);
  const profiles: Record<string, ProfileFixture> = {};
  for (const leg of ["darwin-arm64", "linux-x64", "linux-arm64"] as const) {
    profiles[leg] = makeSlowProfile(leg, k);
  }
  const bootstrap = {
    version: 1,
    tools: { ...SLOW_TOOL_PINS },
    policyInputs: [],
    quality: {
      mutation: {
        scope: options?.scopePatterns ?? ["src/**/*.ts", "!**/*.test.ts"],
        ...(options?.pullRequestScopePatterns ? { pullRequestScope: options.pullRequestScopePatterns } : {}),
        critical: options?.critical ?? CRITICAL_CASES,
      },
    },
  };
  const sharedFiles: Record<string, string> = {
    "superman.config.json": configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "g6-slow", app: "github-actions" }],
    }),
    ".superman/ci/bootstrap.json": JSON.stringify(bootstrap, null, 2),
    ".superman/ci/execution-profiles.json": JSON.stringify({
      version: 1,
      profiles: Object.values(profiles).map((entry) => entry.profile),
    }),
    ".superman/ci/tool-assets.json": JSON.stringify(toolAssetsDocument()),
    ".superman/ci/mutation-dispositions.json": JSON.stringify({ version: 1, dispositions: [] }),
    ".superman/deno-bootstrap/runtime-config.json": JSON.stringify({
      launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
    }),
  };
  for (const [rel, content] of Object.entries(options?.sharedOverrides ?? {})) {
    if (content === null) delete sharedFiles[rel];
    else sharedFiles[rel] = content;
  }
  const hash = slowQualityHash({ ...sharedFiles, ...sourcesAfter }, bootstrap);
  const baseRatchet =
    scenario === "init"
      ? undefined
      : scenario === "tightening"
        ? { jscpdPct: 0, mutationScore: options?.baseRatchetScore ?? 50, qualityInputsHash: hash }
        : {
            jscpdPct: 0,
            mutationScore: options?.baseRatchetScore ?? 50,
            qualityInputsHash: "1".repeat(64),
          };
  const candidateScore =
    scenario === "proposed"
      ? (options?.candidateRatchetScore ?? 80)
      : scenario === "init"
        ? (options?.candidateRatchetScore ?? 80)
        : options?.sameRatchet === true
          ? (options?.baseRatchetScore ?? 50)
          : (options?.candidateRatchetScore ?? 70);
  const candidateHash = scenario === "tightening" && options?.sameRatchet === true ? hash : hash;
  const candidateRatchet =
    scenario === "tightening" && options?.sameRatchet === true
      ? { jscpdPct: 0, mutationScore: options?.baseRatchetScore ?? 50, qualityInputsHash: hash }
      : {
          jscpdPct: 0,
          mutationScore: candidateScore,
          qualityInputsHash: candidateHash,
          ...((options?.includeDecision ?? scenario !== "init") ? { decision: "gate1#1" } : {}),
        };
  const baseFiles: Record<string, string> = {
    ...sharedFiles,
    ...sourcesBefore,
    ...(baseRatchet ? { "superman.ratchet.json": JSON.stringify(baseRatchet) } : {}),
  };
  const candidateFiles: Record<string, string> = {
    ...sharedFiles,
    ...sourcesAfter,
    "superman.ratchet.json": JSON.stringify(candidateRatchet),
  };
  const { cwd, commits } = cloneSlowRepo(branch, options?.ci === true, baseFiles, candidateFiles);
  const { baseSha, headSha, sha } = commits;
  const scopeFiles = Object.keys(sourcesAfter)
    .filter((file) => file.startsWith("src/") && file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .sort();
  const sizes = new Map(scopeFiles.map((file) => [file, Buffer.byteLength(sourcesAfter[file] as string, "utf8")]));
  const weights = Array.from({ length: k }, () => 1);
  const partition = partitionMutationCorpus({
    evaluatedSha: sha,
    scope: scopeFiles,
    blobSizes: sizes,
    shardCount: k,
    temporalFiles: [],
    legOrder: ["linux-x64"],
    shardWeights: weights,
  });
  if (!partition.ok) throw new Error(partition.reason);
  const mode: "proposed" | "tightening" = scenario === "tightening" ? "tightening" : "proposed";
  const prKind: "spec" | "ticket" | "chore" = branch.startsWith("spec/")
    ? "spec"
    : branch.startsWith("ticket/")
      ? "ticket"
      : "chore";
  const runtimeLeg = slowRuntimeLeg();
  const runtimeProfile = (profiles[runtimeLeg] as ProfileFixture).profile;
  const env: Record<string, string | undefined> = {
    ...GIT_ENV,
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_REPOSITORY: "acme/widgets",
    GITHUB_WORKFLOW: ".github/workflows/ci.yml",
    SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
    HEAD_REF: branch,
    RUNNER_NAME: (profiles[runtimeLeg] as ProfileFixture).runnerName,
    RUNNER_ENVIRONMENT: "self-hosted",
    RUNNER_OS: runtimeProfile.os === "macos" ? "macOS" : "Linux",
    RUNNER_ARCH: runtimeProfile.arch === "x64" ? "X64" : "ARM64",
  };
  if (options?.ci === true) {
    const eventDir = mkdtempSync(join(tmpdir(), "superman-slow-event-"));
    tempDirs.push(eventDir);
    const eventPath = join(eventDir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: headSha, ref: branch },
          base: { sha: baseSha },
          merge_commit_sha: sha,
        },
      }),
      "utf8",
    );
    env.GITHUB_ACTIONS = "true";
    env.GITHUB_EVENT_NAME = "pull_request";
    env.GITHUB_EVENT_PATH = eventPath;
    env.GITHUB_SHA = sha;
    env.GITHUB_HEAD_REF = branch;
  }
  const fixture: SlowFixture = {
    cwd,
    shardsDir,
    k,
    sha,
    headSha,
    baseSha,
    branch,
    prKind,
    scenario,
    mode,
    hash,
    scopeFiles,
    sizes,
    partition: partition.partition,
    profiles,
    env,
    expectedChanged: scenario === "tightening" ? (options?.expectedChanged ?? ["src/a.ts"]) : [],
    expectedAdded: scenario === "tightening" ? (options?.expectedAdded ?? ["src/new.ts"]) : [],
    receipts: [],
  };
  fixture.receipts = Array.from({ length: k }, (_, index) => buildSlowShardReceipt(fixture, index));
  return fixture;
}

function buildSlowShardExecutionIdentity(fixture: SlowFixture, index: number): Record<string, unknown> {
  const shard = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
  const profileEntry = fixture.profiles[shard.leg] as ProfileFixture;
  const profile = profileEntry.profile;
  return {
    stage: "gate.ci",
    runId: 42,
    attempt: 1,
    leg: shard.leg,
    platform: profile.platform,
    os: profile.os,
    arch: profile.arch,
    artifactName: `superman-receipt-42-1-${fixture.sha}-${shard.leg}`,
    workflow: ".github/workflows/ci.yml",
    job: `g6-slow-shard (${String(index)})`,
    runnerName: profileEntry.runnerName,
    runnerEnvironment: "self-hosted",
    runnerOs: profile.os === "macos" ? "macOS" : "Linux",
    runnerArch: profile.arch === "x64" ? "X64" : "ARM64",
    eventName: "pull_request",
    ref: "refs/pull/1/merge",
    repository: "acme/widgets",
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
    profileId: profile.id,
    profileHash: profile.profileHash,
    trustProfile: profile.trustProfile,
    environmentKind: profile.environmentKind,
    runnerGroup: profile.runnerGroup,
    runsOn: [...profile.runsOn],
    runnerId: profileEntry.runnerId,
    runnerGroupId: profile.runnerGroupId,
    nativeInventory: profile.nativeInventory,
  };
}

function buildSlowShardReceipt(
  fixture: SlowFixture,
  index: number,
  countsOverride?: ShardCounts,
): Record<string, unknown> {
  const shard = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
  const counts = countsOverride ?? slowShardCounts();
  const score = (100 * counts.Killed) / counts.totalMutants;
  const ownedSet = new Set(shard.files);
  const notMeasured = fixture.scopeFiles.filter((file) => !ownedSet.has(file));
  const changedOwnedFiles = fixture.expectedChanged.filter((file) => ownedSet.has(file)).sort();
  const newOwnedFiles = fixture.expectedAdded.filter((file) => ownedSet.has(file)).sort();
  const tools = { ...SLOW_SHARD_TOOLS };
  return {
    schema: "superman.receipt/1",
    kind: "gate.ci",
    stage: "ci",
    scope: ["G6"],
    satisfiesFullBar: false,
    repo: "acme/widgets",
    baseSha: fixture.baseSha,
    headSha: fixture.headSha,
    testedMergeSha: fixture.sha,
    evaluatedSha: fixture.sha,
    branch: fixture.branch,
    prKind: fixture.prKind,
    tools,
    results: [
      {
        gate: "G6",
        status: "pass",
        toolVersion: "10.1.1",
        engine: "stryker",
        version: "10.1.1",
        score,
        rawCounts: { ...counts },
        notMeasured,
      },
    ],
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    executionIdentity: buildSlowShardExecutionIdentity(fixture, index),
    runtimeIdentity: slowShardRuntimeIdentity(shard.leg),
    quality: {
      lane: "slow",
      shard: {
        algorithm: "lpt-blob-bytes/1",
        shardIndex: index,
        shardCount: fixture.k,
        leg: shard.leg,
        wave: shard.wave,
        partitionDigest: fixture.partition.partitionDigest,
        ownedFiles: [...shard.files],
        notMeasured,
        ownedBytes: shard.totalBytes,
        criticalCases: CRITICAL_CASES.map((item) => ({
          id: item.id,
          case: item.case,
          runner: item.runner,
          status: "pass",
        })),
        deadlineMs: SLOW_SHARD_STRYKER_MS,
        jobCapMs: SLOW_SHARD_JOB_CAP_MS,
        dryRunSkipped: true,
        shardWeights: Array.from({ length: fixture.k }, () => 1),
        qualityInputsHash: fixture.hash,
        criticalCaseIds: CRITICAL_CASES.map((item) => item.id),
        counts: { ...counts },
        mutationScore: score,
        ...(fixture.mode === "tightening"
          ? {
              changedLineChecked: true,
              changedOwnedFiles,
              newOwnedFiles,
              changedLineBlockingSurvivors: 0,
            }
          : {}),
      },
    },
    feedback: "scoped",
    exitCode: 0,
    verdict: "partial-feedback",
    startedAt: "2026-12-21T00:00:00.000Z",
    durationMs: 1000,
  };
}

function setSlowShardCounts(receipt: Record<string, unknown>, counts: ShardCounts): void {
  const shard = qualityShard(receipt);
  setNested(shard, "counts", { ...counts });
  const score = counts.totalMutants > 0 ? (100 * counts.Killed) / counts.totalMutants : 100;
  setNested(shard, "mutationScore", score);
  const results = receipt.results as Array<Record<string, unknown>>;
  const g6 = results.find((entry) => entry.gate === "G6") as Record<string, unknown>;
  setNested(g6, "rawCounts", { ...counts });
  setNested(g6, "score", score);
}

function writeSlowShards(
  fixture: SlowFixture,
  mutate?: (index: number, receipt: Record<string, unknown>) => Record<string, unknown> | undefined,
): void {
  rmSync(fixture.shardsDir, { recursive: true, force: true });
  mkdirSync(fixture.shardsDir, { recursive: true });
  fixture.receipts.forEach((base, index) => {
    const receipt = mutate ? (mutate(index, structuredClone(base)) ?? structuredClone(base)) : base;
    writeFileSync(
      join(fixture.shardsDir, `g6-slow-shard-${String(index)}.json`),
      JSON.stringify(receipt, null, 2),
      "utf8",
    );
  });
}

function slowMergeArgs(fixture: SlowFixture, extras: readonly string[] = []): string[] {
  return [
    "gate",
    "slow-merge",
    "--base",
    fixture.baseSha,
    "--shards",
    fixture.shardsDir,
    "--expected-shards",
    String(fixture.k),
    "--receipt",
    ".superman-ci/merged.json",
    ...extras,
  ];
}

type SlowCliOptions = {
  extras?: readonly string[];
  env?: Record<string, string | undefined>;
  now?: () => number;
};

async function runSlowMergeCli(fixture: SlowFixture, options?: SlowCliOptions): Promise<RunResult> {
  return run(slowMergeArgs(fixture, options?.extras), {
    cwd: fixture.cwd,
    host: rememberingGitHost(),
    env: options?.env ?? fixture.env,
    now: options?.now ?? (() => FIXED_NOW_MS),
  });
}

async function expectSlowPass(fixture: SlowFixture, options?: SlowCliOptions): Promise<Record<string, unknown>> {
  const result = await runSlowMergeCli(fixture, options);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  const receipt = readSlowMerged(fixture);
  expectSchemaValid(receipt);
  return receipt;
}

function detachHead(cwd: string): void {
  execFixtureGit(cwd, ["checkout", "--detach"]);
}

async function withFakeDenoRuntime<T>(work: () => Promise<T>): Promise<T> {
  const denoDir = mkdtempSync(join(tmpdir(), "superman-slow-deno-"));
  tempDirs.push(denoDir);
  const fakeDeno = join(denoDir, "fake-deno");
  writeFileSync(fakeDeno, "deno-binary", "utf8");
  const runtimeHolder = globalThis as unknown as Record<string, unknown>;
  const previousDeno = runtimeHolder.Deno;
  runtimeHolder.Deno = {
    version: { deno: "2.9.9", v8: "14.2.231.9", typescript: "5.9.2" },
    execPath: () => fakeDeno,
    mainModule: "file:///repo/src/main.ts",
    build: { standalone: false },
    permissions: { querySync: () => ({ state: "prompt" }) },
  };
  try {
    return await work();
  } finally {
    if (previousDeno === undefined) delete runtimeHolder.Deno;
    else runtimeHolder.Deno = previousDeno;
  }
}

type FakeGitRule = {
  match: string;
  stdout?: string;
  nulItems?: readonly string[];
  status?: number;
  overflow?: boolean;
};

function fakeGitEnv(
  env: Record<string, string | undefined>,
  rules: readonly FakeGitRule[],
): Record<string, string | undefined> {
  const binDir = mkdtempSync(join(tmpdir(), "superman-fake-git-"));
  tempDirs.push(binDir);
  const realGit = directGitBinary();
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const cases = rules
    .map((rule) => {
      let action: string;
      if (rule.overflow === true) action = "head -c 17000000 /dev/zero; exit 0";
      else if (rule.nulItems !== undefined) {
        action = `printf '%s\\0' ${rule.nulItems.map(quote).join(" ")}; exit ${String(rule.status ?? 0)}`;
      } else if (rule.stdout !== undefined)
        action = `printf '%s' ${quote(rule.stdout)}; exit ${String(rule.status ?? 0)}`;
      else action = `exit ${String(rule.status ?? 1)}`;
      return `  *${quote(rule.match)}*) ${action} ;;`;
    })
    .join("\n");
  const script = `#!/bin/sh\ncase "$*" in\n${cases}\n  *) exec ${quote(realGit)} "$@" ;;\nesac\n`;
  const scriptPath = join(binDir, "git");
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  const fallbackPath = env.PATH ?? process.env.PATH ?? "";
  registerFakeGitPassthrough(
    scriptPath,
    rules.map((rule) => rule.match),
    fallbackPath,
  );
  return { ...env, PATH: `${binDir}:${env.PATH ?? ""}` };
}

function slowMergedPath(fixture: SlowFixture): string {
  return join(realpathSync(fixture.cwd), ".superman-ci", "merged.json");
}

function readSlowMerged(fixture: SlowFixture): Record<string, unknown> {
  return JSON.parse(readFileSync(slowMergedPath(fixture), "utf8")) as Record<string, unknown>;
}

function expectSlowRefusal(
  result: RunResult | { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string },
  fixture: SlowFixture,
  expected?: { pattern?: RegExp; kind?: string },
): Record<string, unknown> {
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(expected?.pattern ?? /G6/);
  expect(result.receipt).toBe(slowMergedPath(fixture));
  const receipt = readSlowMerged(fixture);
  expectSchemaValid(receipt);
  expect(receipt).toMatchObject({
    kind: "gate.ci",
    stage: "ci",
    scope: ["G6"],
    feedback: "scoped",
    satisfiesFullBar: false,
    verdict: "fail",
    exitCode: 1,
  });
  const results = receipt.results as Array<Record<string, unknown>>;
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({
    gate: "G6",
    status: "fail",
    ...(expected?.kind ? { kind: expected.kind } : {}),
  });
  return receipt;
}

describe("superman gate slow-merge D26 sharded PR g6-slow aggregation", () => {
  test("passes proposed baseline refresh, emits ONE scoped gate.ci G6 shardMerge receipt with consensus tools and own runtime identity", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "proposed" });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("G6: pass\n");
    expect(result.receipt).toBe(slowMergedPath(fixture));
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    expect(receipt).toMatchObject({
      schema: "superman.receipt/1",
      kind: "gate.ci",
      stage: "ci",
      scope: ["G6"],
      feedback: "scoped",
      satisfiesFullBar: false,
      verdict: "partial-feedback",
      exitCode: 0,
      repo: "acme/widgets",
      branch: "spec/slow-104",
      prKind: "spec",
      baseSha: fixture.baseSha,
      headSha: fixture.sha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
    });
    expect(receipt.tools).toMatchObject({
      superman: "0.1.0",
      deno: "2.9.9",
      node: "v26.14.0",
      pnpm: "12.29.0",
      archgate: "0.63.0",
      tsrs: "7.1.0-rc.4",
      typescript: "5.9.3",
      biome: "2.6.11",
      vitest: "5.1.2",
      coverageV8: "5.1.2",
      c8: "12.0.0",
      knip: "6.56.0",
      jscpd: "5.4.3",
      stryker: "10.1.1",
    });
    const execution = receipt.executionIdentity as Record<string, unknown>;
    expect(execution).toMatchObject({
      stage: "gate.ci",
      job: "g6-slow",
      runId: 42,
      attempt: 1,
      repository: "acme/widgets",
      workflow: ".github/workflows/ci.yml",
      leg: `${process.platform}-${process.arch}`,
    });
    expect(execution.aggregator).not.toBe(true);
    expect(execution.profileId).toBe(`slow-${`${process.platform}-${process.arch}`}`);
    expect(receipt.runtimeIdentity).toMatchObject({
      host: "node",
      version: process.versions.node,
    });
    const results = receipt.results as Array<Record<string, unknown>>;
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      gate: "G6",
      status: "pass",
      score: 80,
      engine: "stryker",
      version: "10.1.1",
      toolVersion: "10.1.1",
      notMeasured: [],
    });
    expect(results[0].rawCounts).toEqual({
      Killed: 16,
      Survived: 2,
      NoCoverage: 2,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 0,
      totalMutants: 20,
    });
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({
      lane: "slow",
      mode: "proposed",
      ratchetOk: true,
      criticalSurvivors: 0,
      score: 80,
      totalMutants: 20,
      baseline: {
        jscpdPct: 0,
        mutationScore: 80,
        qualityInputsHash: fixture.hash,
        decision: "gate1#1",
      },
      floor: { from: 50, to: 80, decision: "gate1#1" },
      ratchetRefresh: { recorded: 80, approved: 50, measured: 80, gap: 0, Killed: 16, totalMutants: 20 },
    });
    expect(quality.counts).toEqual(results[0].rawCounts);
    const shardMerge = quality.shardMerge as Record<string, unknown>;
    expect(shardMerge).toMatchObject({
      algorithm: "lpt-blob-bytes/1",
      shardCount: 2,
      partitionDigest: fixture.partition.partitionDigest,
      shardWeights: [1, 1],
      legOrder: ["linux-x64"],
      qualityInputsHash: fixture.hash,
      headSha: fixture.sha,
      baseSha: fixture.baseSha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
      prKind: "spec",
      runId: 42,
      attempt: 1,
      repository: "acme/widgets",
      workflow: ".github/workflows/ci.yml",
      mode: "proposed",
      counts: results[0].rawCounts,
      totalMutants: 20,
      excluded: 0,
      mutationScore: 80,
    });
    const shards = shardMerge.shards as Array<Record<string, unknown>>;
    expect(shards).toHaveLength(2);
    for (let index = 0; index < 2; index += 1) {
      const expected = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
      expect(shards[index]).toMatchObject({
        shardIndex: index,
        job: `g6-slow-shard (${String(index)})`,
        leg: expected.leg,
        headSha: fixture.sha,
        baseSha: fixture.baseSha,
        testedMergeSha: fixture.sha,
        evaluatedSha: fixture.sha,
        runId: 42,
        attempt: 1,
        inputIntegrity: { status: "pass", scope: "whole-tree" },
        ownedFiles: expected.files,
        counts: slowShardCounts(),
        totalMutants: 10,
        excluded: 0,
        criticalCaseIds: CRITICAL_CASES.map((item) => item.id),
      });
      expect(shards[index]).not.toHaveProperty("changedLineChecked");
      expect(shards[index]).not.toHaveProperty("changedOwnedFiles");
      expect(shards[index]).not.toHaveProperty("newOwnedFiles");
      expect(shards[index]).not.toHaveProperty("changedLineBlockingSurvivors");
      expect(shards[index]?.executionIdentity).toEqual(buildSlowShardExecutionIdentity(fixture, index));
      expect(shards[index]?.runtimeIdentity).toEqual(slowShardRuntimeIdentity(expected.leg));
      expect(shards[index]?.tools).toEqual({ ...SLOW_SHARD_TOOLS });
    }
  });

  test("passes tightening at or above candidate floor and records changed/new owned provenance", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "tightening" });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({
      lane: "slow",
      mode: "tightening",
      ratchetOk: true,
      criticalSurvivors: 0,
      score: 80,
      totalMutants: 20,
      ratchetTightening: {
        mutationScore: 80,
        totalMutants: 20,
        counts: {
          Killed: 16,
          Survived: 2,
          NoCoverage: 2,
          Timeout: 0,
          CompileError: 0,
          RuntimeError: 0,
          Ignored: 0,
          Pending: 0,
          excluded: 0,
          totalMutants: 20,
        },
      },
    });
    expect(quality.baseline).toBeUndefined();
    expect(quality.floor).toBeUndefined();
    const shardMerge = quality.shardMerge as Record<string, unknown>;
    expect(shardMerge.mode).toBe("tightening");
    const shards = shardMerge.shards as Array<Record<string, unknown>>;
    const seenChanged = new Set<string>();
    const seenNew = new Set<string>();
    for (const [index, entry] of shards.entries()) {
      expect(entry).toMatchObject({
        shardIndex: index,
        changedLineChecked: true,
        changedLineBlockingSurvivors: 0,
      });
      expect(Array.isArray(entry.changedOwnedFiles)).toBe(true);
      expect(Array.isArray(entry.newOwnedFiles)).toBe(true);
      for (const file of entry.changedOwnedFiles as string[]) {
        expect(file).not.toBe("src/b.ts");
        seenChanged.add(file);
      }
      for (const file of entry.newOwnedFiles as string[]) seenNew.add(file);
    }
    expect([...seenChanged]).toEqual(["src/a.ts"]);
    expect([...seenNew]).toEqual(["src/new.ts"]);
  });

  test("ignores empty Git paths when tightening scope patterns match the empty path", async () => {
    const fixture = setupSlowFixture({
      k: 2,
      scenario: "tightening",
      scopePatterns: ["**/*", "!**/*.json", "!**/*.test.ts"],
    });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({ lane: "slow", mode: "tightening", ratchetOk: true });
    const shardMerge = quality.shardMerge as Record<string, unknown>;
    const shards = shardMerge.shards as Array<Record<string, unknown>>;
    expect(shards.flatMap((entry) => entry.changedOwnedFiles as string[]).sort()).toEqual(["src/a.ts"]);
    expect(shards.flatMap((entry) => entry.newOwnedFiles as string[]).sort()).toEqual(["src/new.ts"]);
  });

  test("intersects tightening expectations with declared scope when pullRequestScope is broader", async () => {
    const fixture = setupSlowFixture({
      k: 2,
      scenario: "tightening",
      pullRequestScopePatterns: ["**/*", "!**/*.json", "!**/*.test.ts"],
      sourcesBefore: { ...SLOW_TIGHTENING_BEFORE, "docs/note.md": "old\n" },
      sourcesAfter: { ...SLOW_TIGHTENING_AFTER, "docs/note.md": "new\n" },
    });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({ lane: "slow", mode: "tightening", ratchetOk: true });
    const shardMerge = quality.shardMerge as Record<string, unknown>;
    const shards = shardMerge.shards as Array<Record<string, unknown>>;
    expect(shards.flatMap((entry) => entry.changedOwnedFiles as string[]).sort()).toEqual(["src/a.ts"]);
    expect(shards.flatMap((entry) => entry.newOwnedFiles as string[]).sort()).toEqual(["src/new.ts"]);
  });

  test("passes first-baseline initialization on a spec branch and omits floor", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "init" });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({
      lane: "slow",
      mode: "proposed",
      ratchetOk: true,
      score: 80,
      baseline: { mutationScore: 80, qualityInputsHash: fixture.hash },
    });
    expect(quality.floor).toBeUndefined();
  });

  test("emits own Deno runtimeIdentity with probed digests and real nodeHost when running under Deno", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "proposed" });
    writeSlowShards(fixture);
    const denoDir = mkdtempSync(join(tmpdir(), "superman-slow-deno-"));
    tempDirs.push(denoDir);
    const fakeDeno = join(denoDir, "fake-deno");
    writeFileSync(fakeDeno, "deno-binary", "utf8");
    const runtimeHolder = globalThis as unknown as Record<string, unknown>;
    const previousDeno = runtimeHolder.Deno;
    let result: RunResult;
    try {
      runtimeHolder.Deno = {
        version: { deno: "2.9.9", v8: "14.2.231.9", typescript: "5.9.2" },
        execPath: () => fakeDeno,
        mainModule: "file:///repo/src/main.ts",
        build: { standalone: false },
        permissions: { querySync: () => ({ state: "prompt" }) },
      };
      result = await runSlowMergeCli(fixture);
    } finally {
      if (previousDeno === undefined) delete runtimeHolder.Deno;
      else runtimeHolder.Deno = previousDeno;
    }
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    const runtime = receipt.runtimeIdentity as Record<string, unknown>;
    expect(runtime).toMatchObject({
      host: "deno",
      version: "2.9.9",
      denoVersion: "2.9.9",
      channel: "stable",
      form: "source",
      standalone: false,
      mainModule: "file:///repo/src/main.ts",
      execPath: fakeDeno,
      nodeHost: { nodeDenoGlobal: "undefined" },
      digests: { "runtime-config": expect.stringMatching(/^[a-f0-9]{64}$/u) },
      launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
    });
    expect(runtime.executableSha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  test("verifies slow-merge CI H/B/M via validateCiHbm merge parents and refuses event identity drift", async () => {
    const fixture = setupSlowFixture({ k: 2, ci: true });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    expect(receipt).toMatchObject({
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
    });
    const quality = receipt.quality as Record<string, unknown>;
    const shardMerge = quality.shardMerge as Record<string, unknown>;
    expect(shardMerge).toMatchObject({
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
    });
    expect((shardMerge.shards as Array<Record<string, unknown>>)[0]).toMatchObject({
      headSha: fixture.headSha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
    });

    writeSlowShards(fixture, (index, shard) => {
      if (index === 1) setNested(shard, "headSha", fixture.sha);
      return shard;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /headSha/i });

    const drift = setupSlowFixture({ k: 2, ci: true });
    writeSlowShards(drift);
    const eventPath = drift.env.GITHUB_EVENT_PATH as string;
    const event = JSON.parse(readFileSync(eventPath, "utf8")) as {
      pull_request: { head: { ref: string } };
    };
    event.pull_request.head.ref = "spec/other-branch";
    writeFileSync(eventPath, JSON.stringify(event), "utf8");
    expectSlowRefusal(await runSlowMergeCli(drift), drift, { pattern: /CI H\/B\/M|head\.ref/i });
  });
});

describe("superman gate slow-merge fail-closed shard requirements", () => {
  test("refuses missing, duplicate, extra, malformed, cancelled, failed, symlinked, subdirectory, non-regular, and oversized shard entries", async () => {
    const missing = setupSlowFixture({ k: 2 });
    writeSlowShards(missing);
    rmSync(join(missing.shardsDir, "g6-slow-shard-1.json"));
    expectSlowRefusal(await runSlowMergeCli(missing), missing, { pattern: /missing shard/i });

    const duplicate = setupSlowFixture({ k: 2 });
    writeSlowShards(duplicate, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "shardIndex", 0);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(duplicate), duplicate, { pattern: /duplicate shard index/i });

    const extraFile = setupSlowFixture({ k: 2 });
    writeSlowShards(extraFile);
    writeFileSync(join(extraFile.shardsDir, "notes.txt"), "extra", "utf8");
    expectSlowRefusal(await runSlowMergeCli(extraFile), extraFile, { pattern: /unexpected extra file/i });

    const extraShard = setupSlowFixture({ k: 2 });
    writeSlowShards(extraShard);
    writeFileSync(
      join(extraShard.shardsDir, "g6-slow-shard-2.json"),
      JSON.stringify(extraShard.receipts[0], null, 2),
      "utf8",
    );
    expectSlowRefusal(await runSlowMergeCli(extraShard), extraShard, { pattern: /extra shard file/i });

    const malformed = setupSlowFixture({ k: 2 });
    writeSlowShards(malformed);
    writeFileSync(join(malformed.shardsDir, "g6-slow-shard-1.json"), "{not json", "utf8");
    expectSlowRefusal(await runSlowMergeCli(malformed), malformed, { pattern: /malformed JSON/i });

    const cancelled = setupSlowFixture({ k: 2 });
    writeSlowShards(cancelled, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "verdict", "fail");
        setNested(receipt, "exitCode", 1);
        setNested(receipt, "results", [
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "cancelled by runner" },
        ]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(cancelled), cancelled, { pattern: /cancelled|failed/i });

    const failed = setupSlowFixture({ k: 2 });
    writeSlowShards(failed, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "verdict", "fail");
        setNested(receipt, "exitCode", 1);
        setNested(receipt, "results", [
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "shard timed out" },
        ]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(failed), failed, { pattern: /failed|timed out/i });

    const subdirectory = setupSlowFixture({ k: 2 });
    writeSlowShards(subdirectory);
    rmSync(join(subdirectory.shardsDir, "g6-slow-shard-1.json"));
    mkdirSync(join(subdirectory.shardsDir, "g6-slow-shard-1.json"));
    expectSlowRefusal(await runSlowMergeCli(subdirectory), subdirectory, { pattern: /subdirectory/i });

    const symlink = setupSlowFixture({ k: 2 });
    writeSlowShards(symlink);
    rmSync(join(symlink.shardsDir, "g6-slow-shard-1.json"));
    symlinkSync(join(symlink.shardsDir, "g6-slow-shard-0.json"), join(symlink.shardsDir, "g6-slow-shard-1.json"));
    expectSlowRefusal(await runSlowMergeCli(symlink), symlink, { pattern: /symlink/i });

    const oversized = setupSlowFixture({ k: 2 });
    writeSlowShards(oversized);
    writeFileSync(join(oversized.shardsDir, "g6-slow-shard-1.json"), "x".repeat(MAX_SHARD_RECEIPT_BYTES + 1), "utf8");
    expectSlowRefusal(await runSlowMergeCli(oversized), oversized, { pattern: /oversized/i });

    const missingDir = setupSlowFixture({ k: 2 });
    rmSync(missingDir.shardsDir, { recursive: true, force: true });
    expectSlowRefusal(await runSlowMergeCli(missingDir), missingDir, { pattern: /shard directory missing/i });
  }, 180_000);

  test("refuses symlinked or non-directory shards paths, unsafe receipts, and Git errors with exit 2", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const linkedDir = `${fixture.shardsDir}-link`;
    symlinkSync(fixture.shardsDir, linkedDir);
    tempDirs.push(linkedDir);
    const linked = await runSlowMergeCli(fixture, { extras: [] });
    expect(linked.code).toBe(0);
    const symlinkRun = await run(
      [
        "gate",
        "slow-merge",
        "--base",
        fixture.baseSha,
        "--shards",
        linkedDir,
        "--expected-shards",
        "2",
        "--receipt",
        ".superman-ci/other.json",
      ],
      { cwd: fixture.cwd, host: rememberingGitHost(), env: fixture.env, now: () => FIXED_NOW_MS },
    );
    expect(symlinkRun.code).toBe(2);
    expect(symlinkRun.stderr).toContain("symlink");
    expect(symlinkRun.receipt).toBeUndefined();

    const outsideDir = mkdtempSync(join(tmpdir(), "superman-slow-outside-"));
    tempDirs.push(outsideDir);
    const filePath = join(outsideDir, "not-a-dir");
    writeFileSync(filePath, "x", "utf8");
    const notDir = await run(
      [
        "gate",
        "slow-merge",
        "--base",
        fixture.baseSha,
        "--shards",
        filePath,
        "--expected-shards",
        "2",
        "--receipt",
        ".superman-ci/other.json",
      ],
      { cwd: fixture.cwd, host: rememberingGitHost(), env: fixture.env, now: () => FIXED_NOW_MS },
    );
    expect(notDir.code).toBe(2);
    expect(notDir.stderr).toContain("not a directory");
    expect(notDir.receipt).toBeUndefined();

    const trackedReceipt = await runSlowMergeCli(fixture, { extras: [] });
    expect(trackedReceipt.code).toBe(0);
    const unsafe = await run(
      [
        "gate",
        "slow-merge",
        "--base",
        fixture.baseSha,
        "--shards",
        fixture.shardsDir,
        "--expected-shards",
        "2",
        "--receipt",
        "superman.config.json",
      ],
      { cwd: fixture.cwd, host: rememberingGitHost(), env: fixture.env, now: () => FIXED_NOW_MS },
    );
    expect(unsafe.code).toBe(2);
    expect(unsafe.stderr).toContain("receipt cannot overwrite");
    expect(unsafe.receipt).toBeUndefined();

    const badBase = await run(
      [
        "gate",
        "slow-merge",
        "--base",
        "refs/does-not-exist",
        "--shards",
        fixture.shardsDir,
        "--expected-shards",
        "2",
        "--receipt",
        ".superman-ci/bad-base.json",
      ],
      { cwd: fixture.cwd, host: rememberingGitHost(), env: fixture.env, now: () => FIXED_NOW_MS },
    );
    expect(badBase.code).toBe(2);
    expect(badBase.stderr).toContain("gate slow-merge:");
    expect(badBase.receipt).toBeUndefined();
  });

  test("refuses wrong kind, stage, scope, feedback, verdict, lane, algorithm, shard count, and exits", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    const cases: Array<{ name: string; pattern: RegExp; mutate: (receipt: Record<string, unknown>) => void }> = [
      { name: "kind", pattern: /kind must be gate\.ci/i, mutate: (r) => setNested(r, "kind", "gate.nightly") },
      { name: "stage", pattern: /stage must be ci/i, mutate: (r) => setNested(r, "stage", "nightly") },
      { name: "scope", pattern: /scope/i, mutate: (r) => setNested(r, "scope", ["G6", "G8"]) },
      { name: "feedback", pattern: /feedback/i, mutate: (r) => setNested(r, "feedback", "full") },
      { name: "full bar", pattern: /satisfiesFullBar/i, mutate: (r) => setNested(r, "satisfiesFullBar", true) },
      { name: "verdict", pattern: /partial-feedback/i, mutate: (r) => setNested(r, "verdict", "pass") },
      { name: "exit code", pattern: /exitCode/i, mutate: (r) => setNested(r, "exitCode", 1) },
      {
        name: "lane",
        pattern: /lane must be slow/i,
        mutate: (r) => setNested(r.quality as Record<string, unknown>, "lane", "corpus"),
      },
      {
        name: "algorithm",
        pattern: /algorithm/i,
        mutate: (r) => setNested(qualityShard(r), "algorithm", "other"),
      },
      {
        name: "shardCount",
        pattern: /shardCount/i,
        mutate: (r) => setNested(qualityShard(r), "shardCount", 5),
      },
      {
        name: "missing shard report",
        pattern: /counts|quality\.shard/i,
        mutate: (r) => setNested(qualityShard(r), "counts", undefined),
      },
    ];
    for (const entry of cases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(receipt);
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: entry.pattern });
    }
    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "results", [
          { gate: "G6", status: "pass" },
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "extra failure" },
        ]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /failed|one passing G6/i });
  });

  test("refuses cross-run, cross-commit, cross-profile, tool, runtime, and inputIntegrity shard mismatches", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    const cases: Array<{
      name: string;
      pattern: RegExp;
      mutate: (receipt: Record<string, unknown>) => void;
    }> = [
      {
        name: "baseSha",
        pattern: /baseSha/i,
        mutate: (r) => setNested(r, "baseSha", "a".repeat(40)),
      },
      { name: "headSha", pattern: /headSha/i, mutate: (r) => setNested(r, "headSha", "a".repeat(40)) },
      {
        name: "testedMergeSha",
        pattern: /testedMergeSha/i,
        mutate: (r) => setNested(r, "testedMergeSha", "a".repeat(40)),
      },
      {
        name: "evaluatedSha",
        pattern: /evaluatedSha/i,
        mutate: (r) => setNested(r, "evaluatedSha", "a".repeat(40)),
      },
      { name: "branch", pattern: /branch/i, mutate: (r) => setNested(r, "branch", "ticket/other-1") },
      { name: "prKind", pattern: /prKind/i, mutate: (r) => setNested(r, "prKind", "ticket") },
      {
        name: "runId mismatch",
        pattern: /runId/i,
        mutate: (r) => setNested(executionIdentityOf(r), "runId", 43),
      },
      {
        name: "attempt mismatch",
        pattern: /attempt/i,
        mutate: (r) => setNested(executionIdentityOf(r), "attempt", 2),
      },
      {
        name: "repository mismatch",
        pattern: /repository/i,
        mutate: (r) => setNested(executionIdentityOf(r), "repository", "acme/other"),
      },
      {
        name: "workflow mismatch",
        pattern: /workflow/i,
        mutate: (r) => setNested(executionIdentityOf(r), "workflow", ".github/workflows/other.yml"),
      },
      {
        name: "profile hash",
        pattern: /profileHash/i,
        mutate: (r) => setNested(executionIdentityOf(r), "profileHash", "e".repeat(64)),
      },
      {
        name: "unknown profile",
        pattern: /unknown execution profile/i,
        mutate: (r) => setNested(executionIdentityOf(r), "profileId", "unknown-profile"),
      },
      {
        name: "job",
        pattern: /executionIdentity\.job g6-slow-shard \(9\) must be g6-slow-shard \(1\)/,
        mutate: (r) => setNested(executionIdentityOf(r), "job", "g6-slow-shard (9)"),
      },
      {
        name: "runtime version",
        pattern: /runtime/i,
        mutate: (r) => setNested(runtimeIdentityOf(r), "version", "2.9.8"),
      },
      {
        name: "runtime node shim",
        pattern: /runtime|nodeHost/i,
        mutate: (r) => setNested(asRuntimeNode(runtimeIdentityOf(r)), "nodeDenoGlobal", "object"),
      },
      {
        name: "inputIntegrity missing",
        pattern: /inputIntegrity/i,
        mutate: (r) => {
          delete r.inputIntegrity;
        },
      },
      {
        name: "inputIntegrity fail",
        pattern: /inputIntegrity/i,
        mutate: (r) => setNested(r, "inputIntegrity", { status: "fail", scope: "whole-tree", reason: "dirty" }),
      },
      {
        name: "inputIntegrity scope",
        pattern: /inputIntegrity/i,
        mutate: (r) => setNested(r, "inputIntegrity", { status: "pass", scope: "gate-inputs" }),
      },
    ];
    for (const entry of cases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(receipt);
        return receipt;
      });
      const receipt = expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: entry.pattern });
      if (entry.name === "inputIntegrity missing") {
        expect(receipt.inputIntegrity).toMatchObject({
          status: "fail",
          scope: "whole-tree",
          reason: "slow shard inputIntegrity is missing",
        });
      } else if (entry.name === "inputIntegrity fail") {
        expect(receipt.inputIntegrity).toMatchObject({
          status: "fail",
          scope: "whole-tree",
          reason: "dirty",
        });
      } else if (entry.name.startsWith("inputIntegrity")) {
        expect(receipt.inputIntegrity).toMatchObject({ status: "fail", scope: "whole-tree" });
      }
    }
    const missingFields: Array<{
      pattern: RegExp;
      mutate: (r: Record<string, unknown>) => void;
    }> = [
      {
        pattern: /slow shard 1 missing baseSha/,
        mutate: (r) => {
          delete r.baseSha;
        },
      },
      {
        pattern: /slow shard 1 executionIdentity\.runId must be a positive safe integer/,
        mutate: (r) => {
          delete executionIdentityOf(r).runId;
        },
      },
      {
        pattern: /slow shard 1 executionIdentity\.runId must be a positive safe integer/,
        mutate: (r) => setNested(executionIdentityOf(r), "runId", 0),
      },
      {
        pattern: /slow shard 1 executionIdentity\.runId must be a positive safe integer/,
        mutate: (r) => setNested(executionIdentityOf(r), "runId", "42"),
      },
      {
        pattern: /slow shard 1 executionIdentity\.attempt must be a positive safe integer/,
        mutate: (r) => {
          delete executionIdentityOf(r).attempt;
        },
      },
      {
        pattern: /slow shard 1 executionIdentity\.attempt must be a positive safe integer/,
        mutate: (r) => setNested(executionIdentityOf(r), "attempt", 0),
      },
      {
        pattern: /slow shard 1 executionIdentity\.attempt must be a positive safe integer/,
        mutate: (r) => setNested(executionIdentityOf(r), "attempt", 1.5),
      },
      {
        pattern: /slow shard 1 executionIdentity\.repository must be non-empty/,
        mutate: (r) => setNested(executionIdentityOf(r), "repository", ""),
      },
      {
        pattern: /slow shard 1 executionIdentity\.workflow must be non-empty/,
        mutate: (r) => setNested(executionIdentityOf(r), "workflow", ""),
      },
      {
        pattern: /executionIdentity/,
        mutate: (r) => {
          delete r.executionIdentity;
        },
      },
      {
        pattern: /runtimeIdentity/,
        mutate: (r) => {
          delete r.runtimeIdentity;
        },
      },
      {
        pattern: /tools/,
        mutate: (r) => {
          delete r.tools;
        },
      },
      {
        pattern: /tool/i,
        mutate: (r) => setNested(r.tools as Record<string, unknown>, "typescript", "5.9.4"),
      },
      {
        pattern: /missing pinned tool/i,
        mutate: (r) => {
          delete (r.tools as Record<string, unknown>).pnpm;
        },
      },
    ];
    for (const entry of missingFields) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(receipt);
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: entry.pattern });
    }
    writeSlowShards(fixture, (index, receipt) => {
      if (index === 0) setNested(receipt.tools as Record<string, unknown>, "node", "v26.14.0");
      if (index === 1) setNested(receipt.tools as Record<string, unknown>, "node", "v26.15.0");
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /node.*disagrees|consensus/i,
    });
  }, 180_000);

  test("refuses own executionIdentity and runtimeIdentity failures with exit 1 and diagnostic receipts", async () => {
    const base = setupSlowFixture({ k: 2 });
    writeSlowShards(base);
    const envCases: Array<{ name: string; env: Record<string, string | undefined>; pattern: RegExp }> = [
      {
        name: "missing runId",
        env: { ...base.env, GITHUB_RUN_ID: undefined },
        pattern: /executionIdentity\.runId must be a positive safe integer/,
      },
      {
        name: "non-integer runId",
        env: { ...base.env, GITHUB_RUN_ID: "abc" },
        pattern: /executionIdentity\.runId must be a positive safe integer/,
      },
      {
        name: "missing attempt",
        env: { ...base.env, GITHUB_RUN_ATTEMPT: undefined },
        pattern: /executionIdentity\.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT/,
      },
      {
        name: "zero attempt",
        env: { ...base.env, GITHUB_RUN_ATTEMPT: "0" },
        pattern: /executionIdentity\.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT/,
      },
      {
        name: "leading zero attempt",
        env: { ...base.env, GITHUB_RUN_ATTEMPT: "01" },
        pattern: /executionIdentity\.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT/,
      },
      {
        name: "exponent attempt",
        env: { ...base.env, GITHUB_RUN_ATTEMPT: "1e2" },
        pattern: /executionIdentity\.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT/,
      },
      {
        name: "trailing space attempt",
        env: { ...base.env, GITHUB_RUN_ATTEMPT: "1 " },
        pattern: /executionIdentity\.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT/,
      },
      {
        name: "empty repository",
        env: { ...base.env, GITHUB_REPOSITORY: undefined },
        pattern: /executionIdentity\.repository must be non-empty/,
      },
      {
        name: "empty workflow",
        env: { ...base.env, SUPERMAN_WORKFLOW: undefined, GITHUB_WORKFLOW: undefined },
        pattern: /executionIdentity\.workflow must be non-empty/,
      },
      {
        name: "unknown runner",
        env: { ...base.env, RUNNER_NAME: "unknown-runner" },
        pattern: /profile/i,
      },
    ];
    for (const entry of envCases) {
      expectSlowRefusal(await runSlowMergeCli(base, { env: entry.env }), base, { pattern: entry.pattern });
    }
  });
});

function asRuntimeNode(runtime: Record<string, unknown>): Record<string, unknown> {
  return runtime.nodeHost as Record<string, unknown>;
}

describe("superman gate slow-merge partition, ratchet, counts, critical, tightening, and integrity refusals", () => {
  test("refuses partitionDigest, leg, ownedFiles, notMeasured, weights, qualityInputsHash, wave, ownedBytes, and score mismatches", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    const cases: Array<{ pattern: RegExp; mutate: (receipt: Record<string, unknown>) => void }> = [
      {
        pattern: /partitionDigest/,
        mutate: (r) => setNested(qualityShard(r), "partitionDigest", "e".repeat(64)),
      },
      {
        pattern: /leg/i,
        mutate: (r) => setNested(qualityShard(r), "leg", "linux-arm64"),
      },
      {
        pattern: /leg.*canonical|canonical.*leg/i,
        mutate: (r) => setNested(qualityShard(r), "leg", "macos-arm64"),
      },
      {
        pattern: /sorted and unique/,
        mutate: (r) => {
          const owned = qualityShard(r).ownedFiles as string[];
          if (owned.length > 1) setNested(qualityShard(r), "ownedFiles", [...owned].reverse());
        },
      },
      {
        pattern: /shardWeights/,
        mutate: (r) => setNested(qualityShard(r), "shardWeights", [1, 2]),
      },
      {
        pattern: /qualityInputsHash/,
        mutate: (r) => setNested(qualityShard(r), "qualityInputsHash", "e".repeat(64)),
      },
      {
        pattern: /ownedBytes/,
        mutate: (r) => setNested(qualityShard(r), "ownedBytes", 1),
      },
      {
        pattern: /wave/,
        mutate: (r) => setNested(qualityShard(r), "wave", 9),
      },
      {
        pattern: /mutationScore|shard counts/,
        mutate: (r) => setNested(qualityShard(r), "mutationScore", 90),
      },
    ];
    for (const entry of cases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(receipt);
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: entry.pattern });
    }

    const shard0Owned = (fixture.partition.shards[0] as MutationShardPartition["shards"][number]).files;
    const shard1Owned = (fixture.partition.shards[1] as MutationShardPartition["shards"][number]).files;
    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const merged = [...new Set([...shard1Owned, shard0Owned[0] as string])].sort();
        setNested(qualityShard(receipt), "ownedFiles", merged);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /overlap/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(
          qualityShard(receipt),
          "ownedFiles",
          shard1Owned.filter((file) => file !== shard1Owned[0]),
        );
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /omits|ownedFiles union/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(qualityShard(receipt), "ownedFiles", [...new Set([...shard1Owned, "src/extra.ts"])].sort());
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /out-of-scope|extra file/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const notMeasured = qualityShard(receipt).notMeasured as string[];
        setNested(qualityShard(receipt), "notMeasured", notMeasured.slice(0, -1));
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /notMeasured/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "shardCount", 3);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /shardCount/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 0) setNested(receipt, "results", [{ gate: "G6", status: "fail", reason: "stale report" }]);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /failed|stale/i, kind: "incomplete-report" });
  });

  test("refuses CLI shard-leg/weights that disagree with shards and K greater than scope |S|", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const weightsDisagree = await runSlowMergeCli(fixture, { extras: ["--shard-weights", "2,1"] });
    expect(weightsDisagree.code).toBe(1);
    expect(weightsDisagree.stderr).toMatch(/shardWeights|partitionDigest|ownedFiles/i);
    expect(weightsDisagree.receipt).toBe(slowMergedPath(fixture));

    writeSlowShards(fixture);
    const legDisagree = await runSlowMergeCli(fixture, { extras: ["--shard-leg", "linux-arm64"] });
    expect(legDisagree.code).toBe(1);
    expect(legDisagree.stderr).toMatch(/leg|partition/i);
    expect(legDisagree.receipt).toBe(slowMergedPath(fixture));

    writeSlowShards(fixture);
    const tooMany = await run(
      [
        "gate",
        "slow-merge",
        "--base",
        fixture.baseSha,
        "--shards",
        fixture.shardsDir,
        "--expected-shards",
        "5",
        "--receipt",
        ".superman-ci/too-many.json",
      ],
      { cwd: fixture.cwd, host: rememberingGitHost(), env: fixture.env, now: () => FIXED_NOW_MS },
    );
    expect(tooMany.code).toBe(1);
    expect(tooMany.stderr).toMatch(/exceeds declared scope/i);
    const tooManyReceipt = JSON.parse(
      readFileSync(join(realpathSync(fixture.cwd), ".superman-ci", "too-many.json"), "utf8"),
    ) as Record<string, unknown>;
    expectSchemaValid(tooManyReceipt);
  });

  test("enforces inspectQualityRatchet refusals, proposed refresh floor, and tightening floor", async () => {
    const ticketProposed = setupSlowFixture({ k: 2, scenario: "proposed", branch: "ticket/slow-104" });
    writeSlowShards(ticketProposed);
    expectSlowRefusal(await runSlowMergeCli(ticketProposed), ticketProposed, {
      pattern: /spec-kind|baseline/i,
      kind: "policy-refusal",
    });

    const noDecision = setupSlowFixture({ k: 2, scenario: "proposed", includeDecision: false });
    writeSlowShards(noDecision);
    expectSlowRefusal(await runSlowMergeCli(noDecision), noDecision, {
      pattern: /decision/i,
      kind: "policy-refusal",
    });

    const sameRatchet = setupSlowFixture({ k: 2, scenario: "tightening", sameRatchet: true });
    writeSlowShards(sameRatchet);
    expectSlowRefusal(await runSlowMergeCli(sameRatchet), sameRatchet, {
      pattern: /refresh|tightening/i,
      kind: "policy-refusal",
    });

    const forged = setupSlowFixture({ k: 2, scenario: "proposed", candidateRatchetScore: 81 });
    writeSlowShards(forged);
    const forgedReceipt = expectSlowRefusal(await runSlowMergeCli(forged), forged, {
      pattern: /proposed|forged|measured/i,
      kind: "policy-refusal",
    });
    expect(forgedReceipt.quality).toMatchObject({
      ratchetOk: false,
      baseline: { mutationScore: 81 },
      score: 80,
      ratchetRefresh: { recorded: 81, approved: 50, measured: 80, gap: -1, Killed: 16, totalMutants: 20 },
    });

    const belowFloor = setupSlowFixture({ k: 2, scenario: "tightening", candidateRatchetScore: 90 });
    writeSlowShards(belowFloor);
    const belowReceipt = expectSlowRefusal(await runSlowMergeCli(belowFloor), belowFloor, {
      pattern: /below tightening floor/i,
      kind: "policy-refusal",
    });
    expect(belowReceipt.quality).toMatchObject({ ratchetOk: false, score: 80 });

    const lowered = setupSlowFixture({ k: 2, scenario: "tightening", candidateRatchetScore: 40 });
    writeSlowShards(lowered);
    expectSlowRefusal(await runSlowMergeCli(lowered), lowered, {
      pattern: /lowers approved floor/i,
      kind: "policy-refusal",
    });
  });

  test("applies the D27 baseline refresh floor and lowering/first-baseline gap limits in slow-merge", async () => {
    const above = setupSlowFixture({ k: 2, scenario: "proposed", candidateRatchetScore: 80 });
    writeSlowShards(above, (index, receipt) => {
      if (index === 1) {
        setSlowShardCounts(receipt, { ...slowShardCounts(), Killed: 9, Survived: 0, NoCoverage: 1 });
      }
      return receipt;
    });
    const aboveResult = await runSlowMergeCli(above);
    expect(aboveResult.code, aboveResult.stderr).toBe(0);
    const aboveReceipt = readSlowMerged(above);
    expectSchemaValid(aboveReceipt);
    expect(aboveReceipt.quality).toMatchObject({
      lane: "slow",
      mode: "proposed",
      ratchetOk: true,
      score: 85,
      baseline: { mutationScore: 80 },
      floor: { from: 50, to: 80, decision: "gate1#1" },
      ratchetRefresh: { recorded: 80, approved: 50, measured: 85, gap: 5, Killed: 17, totalMutants: 20 },
    });
    const aboveShardMerge = (aboveReceipt.quality as Record<string, unknown>).shardMerge as Record<string, unknown>;
    expect(aboveShardMerge).not.toHaveProperty("ratchetRefresh");
    expect(aboveShardMerge.mutationScore).toBe(85);

    const loweringOverApproved = setupSlowFixture({
      k: 2,
      scenario: "proposed",
      baseRatchetScore: 79.98,
      candidateRatchetScore: 79.95,
    });
    writeSlowShards(loweringOverApproved);
    const loweringOverApprovedReceipt = expectSlowRefusal(
      await runSlowMergeCli(loweringOverApproved),
      loweringOverApproved,
      {
        pattern: /forged baseline metric/i,
        kind: "policy-refusal",
      },
    );
    expect(loweringOverApprovedReceipt.quality).toMatchObject({
      ratchetOk: false,
      score: 80,
      baseline: { mutationScore: 79.95 },
      floor: { from: 79.98, to: 79.95, decision: "gate1#1" },
      ratchetRefresh: { recorded: 79.95, approved: 79.98, measured: 80, gap: 0.05, Killed: 16, totalMutants: 20 },
    });

    const lowered = setupSlowFixture({
      k: 2,
      scenario: "proposed",
      baseRatchetScore: 90,
      candidateRatchetScore: 79.95,
    });
    writeSlowShards(lowered);
    const loweredResult = await runSlowMergeCli(lowered);
    expect(loweredResult.code, loweredResult.stderr).toBe(0);
    const loweredReceipt = readSlowMerged(lowered);
    expectSchemaValid(loweredReceipt);
    expect(loweredReceipt.quality).toMatchObject({
      lane: "slow",
      mode: "proposed",
      ratchetOk: true,
      score: 80,
      baseline: { mutationScore: 79.95 },
      floor: { from: 90, to: 79.95, decision: "gate1#1" },
      ratchetRefresh: { recorded: 79.95, approved: 90, measured: 80, gap: 0.05, Killed: 16, totalMutants: 20 },
    });

    const loweredTooFar = setupSlowFixture({
      k: 2,
      scenario: "proposed",
      baseRatchetScore: 90,
      candidateRatchetScore: 79.8,
    });
    writeSlowShards(loweredTooFar);
    const loweredTooFarReceipt = expectSlowRefusal(await runSlowMergeCli(loweredTooFar), loweredTooFar, {
      pattern: /0\.10 points/i,
      kind: "policy-refusal",
    });
    expect(loweredTooFarReceipt.quality).toMatchObject({
      ratchetOk: false,
      score: 80,
      ratchetRefresh: { recorded: 79.8, approved: 90, measured: 80, gap: 0.2, Killed: 16, totalMutants: 20 },
    });

    const initialized = setupSlowFixture({ k: 2, scenario: "init", candidateRatchetScore: 79.95 });
    writeSlowShards(initialized);
    const initializedResult = await runSlowMergeCli(initialized);
    expect(initializedResult.code, initializedResult.stderr).toBe(0);
    const initializedReceipt = readSlowMerged(initialized);
    expectSchemaValid(initializedReceipt);
    expect(initializedReceipt.quality).toMatchObject({
      lane: "slow",
      mode: "proposed",
      ratchetOk: true,
      score: 80,
      baseline: { mutationScore: 79.95 },
      ratchetRefresh: { recorded: 79.95, approved: null, measured: 80, gap: 0.05, Killed: 16, totalMutants: 20 },
    });
    expect((initializedReceipt.quality as Record<string, unknown>).floor).toBeUndefined();

    const initializedTooFar = setupSlowFixture({ k: 2, scenario: "init", candidateRatchetScore: 79.8 });
    writeSlowShards(initializedTooFar);
    const initializedTooFarReceipt = expectSlowRefusal(await runSlowMergeCli(initializedTooFar), initializedTooFar, {
      pattern: /0\.10 points/i,
      kind: "policy-refusal",
    });
    expect(initializedTooFarReceipt.quality).toMatchObject({
      ratchetOk: false,
      score: 80,
      ratchetRefresh: { recorded: 79.8, approved: null, measured: 80, gap: 0.2, Killed: 16, totalMutants: 20 },
    });
  });

  test("refuses invalidating outcomes, bad count integers/sums, zero totals, aggregate overflow, missing counts, and G6 disagreement", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    for (const key of ["CompileError", "RuntimeError", "Ignored", "Pending"] as const) {
      const counts = { ...slowShardCounts(), [key]: 1 };
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) setSlowShardCounts(receipt, counts);
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
        pattern: new RegExp(`invalidating outcome ${key}`, "i"),
      });
    }
    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "counts", { ...slowShardCounts(), Killed: -1 });
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /non-negative integer/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setSlowShardCounts(receipt, { ...slowShardCounts(), Survived: 2 });
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /sum to totalMutants/i });

    const zeroCounts: ShardCounts = {
      Killed: 0,
      Survived: 0,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 1,
      totalMutants: 0,
    };
    writeSlowShards(fixture, (_index, receipt) => {
      setSlowShardCounts(receipt, zeroCounts);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /totalMutants must be positive/i });

    const overflowCounts: ShardCounts = { ...slowShardCounts(), excluded: Number.MAX_SAFE_INTEGER };
    writeSlowShards(fixture, (_index, receipt) => {
      setSlowShardCounts(receipt, overflowCounts);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /overflow/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const q = qualityShard(receipt);
        delete q.counts;
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /missing shard report counts/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const results = receipt.results as Array<Record<string, unknown>>;
        const g6 = results[0] as Record<string, unknown>;
        setNested(g6, "rawCounts", { ...slowShardCounts(), Killed: 9 });
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /rawCounts/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const results = receipt.results as Array<Record<string, unknown>>;
        setNested(results[0] as Record<string, unknown>, "score", 99);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /G6 score|score/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const results = receipt.results as Array<Record<string, unknown>>;
        setNested(results[0] as Record<string, unknown>, "notMeasured", ["src/stale.ts"]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /notMeasured/i });
  });

  test("refuses missing, unresolved, duplicated, mismatched, or undeclared critical acceptance evidence", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    const cases: Array<{
      pattern: RegExp;
      mutate: (shard: Record<string, unknown>) => void;
    }> = [
      {
        pattern: /missing critical acceptance case IDs/i,
        mutate: (shard) => {
          delete shard.criticalCaseIds;
        },
      },
      {
        pattern: /missing critical acceptance case id/i,
        mutate: (shard) => {
          const ids = shard.criticalCaseIds as string[];
          setNested(shard, "criticalCaseIds", ids.slice(1));
        },
      },
      {
        pattern: /unresolved/i,
        mutate: (shard) => {
          const casesList = shard.criticalCases as Array<Record<string, unknown>>;
          setNested(casesList[0] as Record<string, unknown>, "status", "fail");
        },
      },
      {
        pattern: /duplicate critical acceptance case/i,
        mutate: (shard) => {
          const casesList = shard.criticalCases as Array<Record<string, unknown>>;
          casesList.push(structuredClone(casesList[0] as Record<string, unknown>));
        },
      },
      {
        pattern: /mismatched/i,
        mutate: (shard) => {
          const casesList = shard.criticalCases as Array<Record<string, unknown>>;
          setNested(casesList[0] as Record<string, unknown>, "case", "test/other.test.ts");
        },
      },
      {
        pattern: /missing critical acceptance case/i,
        mutate: (shard) => {
          const casesList = shard.criticalCases as Array<Record<string, unknown>>;
          casesList.shift();
        },
      },
      {
        pattern: /undeclared critical acceptance case/i,
        mutate: (shard) => {
          const casesList = shard.criticalCases as Array<Record<string, unknown>>;
          casesList.push({ id: "undeclared-case", case: "test/x.test.ts", runner: "vitest", status: "pass" });
        },
      },
    ];
    for (const entry of cases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(qualityShard(receipt));
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
        pattern: entry.pattern,
        kind: "critical-survivor",
      });
    }
  });

  test("refuses tightening changedLine provenance gaps, delete-only inclusion, unowned claims, and missing provenance flags", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "tightening" });
    const ownerOf = (file: string): number => fixture.partition.shards.findIndex((shard) => shard.files.includes(file));
    const ownerA = ownerOf("src/a.ts");
    const ownerNew = ownerOf("src/new.ts");
    const ownerDeleteOnly = ownerOf("src/b.ts");
    const notOwnerA = ownerA === 0 ? 1 : 0;

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "changedLineChecked", false);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /changedLineChecked/i });
    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "changedLineBlockingSurvivors", 1);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /changedLineBlockingSurvivors/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === ownerA) setNested(qualityShard(receipt), "changedOwnedFiles", []);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /changedOwnedFiles|incomplete|missing/i,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === ownerNew) setNested(qualityShard(receipt), "newOwnedFiles", []);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /newOwnedFiles|incomplete|missing/i,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === ownerDeleteOnly) {
        const changed = qualityShard(receipt).changedOwnedFiles as string[];
        setNested(qualityShard(receipt), "changedOwnedFiles", [...new Set([...changed, "src/b.ts"])].sort());
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /changedOwnedFiles|unexpected|changed file/i,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === notOwnerA) {
        setNested(qualityShard(receipt), "changedOwnedFiles", ["src/a.ts"]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /changedOwnedFiles contains unowned file src\/a\.ts/,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(qualityShard(receipt), "newOwnedFiles", ["src/c.ts"]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /newOwnedFiles|unexpected/i });
  });

  test("measures own whole-tree inputIntegrity: dirty before merge and mutated during merge fail closed", async () => {
    const dirty = setupSlowFixture({ k: 2 });
    writeSlowShards(dirty);
    writeFileSync(join(dirty.cwd, "dirty-untracked.txt"), "dirty", "utf8");
    const dirtyReceipt = expectSlowRefusal(await runSlowMergeCli(dirty), dirty, {
      pattern: /dirty|inputIntegrity/i,
      kind: "policy-refusal",
    });
    expect(dirtyReceipt.inputIntegrity).toMatchObject({
      status: "fail",
      scope: "whole-tree",
      reason: expect.stringMatching(/dirty/i),
    });

    const mutated = setupSlowFixture({ k: 2 });
    writeSlowShards(mutated);
    let calls = 0;
    const result = await run(slowMergeArgs(mutated), {
      cwd: mutated.cwd,
      host: rememberingGitHost(),
      env: mutated.env,
      now: () => {
        calls += 1;
        if (calls === 2) writeFileSync(join(mutated.cwd, "mutated-during-merge.txt"), "x", "utf8");
        return FIXED_NOW_MS;
      },
    });
    const mutatedReceipt = expectSlowRefusal(result, mutated, {
      pattern: /mutated|inputIntegrity/i,
      kind: "policy-refusal",
    });
    expect(mutatedReceipt.inputIntegrity).toMatchObject({
      status: "fail",
      scope: "whole-tree",
      reason: expect.stringMatching(/mutated/i),
    });
  });

  test("refuses an own Deno runtimeIdentity with a non-real nodeHost probe", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const binDir = mkdtempSync(join(tmpdir(), "superman-slow-fake-node-"));
    tempDirs.push(binDir);
    const fakeNode = join(binDir, "node");
    writeFileSync(fakeNode, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo v26.5.0; else echo object; fi\n', "utf8");
    chmodSync(fakeNode, 0o755);
    const fakeDeno = join(binDir, "deno");
    writeFileSync(fakeDeno, "deno-binary", "utf8");
    const runtimeHolder = globalThis as unknown as Record<string, unknown>;
    const previousDeno = runtimeHolder.Deno;
    let result: RunResult;
    try {
      runtimeHolder.Deno = {
        version: { deno: "2.9.9", v8: "14.2.231.9", typescript: "5.9.2" },
        execPath: () => fakeDeno,
        mainModule: "file:///repo/src/main.ts",
        build: { standalone: false },
        permissions: { querySync: () => ({ state: "prompt" }) },
      };
      result = await runSlowMergeCli(fixture, {
        env: { ...fixture.env, SUPERMAN_NODE_BIN: fakeNode },
      });
    } finally {
      if (previousDeno === undefined) delete runtimeHolder.Deno;
      else runtimeHolder.Deno = previousDeno;
    }
    const receipt = expectSlowRefusal(result, fixture, {
      pattern: /nodeHost|runtimeIdentity/i,
      kind: "policy-refusal",
    });
    expect(receipt.quality).toBeUndefined();
  });

  test("direct runSlowMerge validates options before Git and emits a receipt only for verification refusals", async () => {
    for (const expectedShards of [0, -1, 1.5, Number.NaN, MAX_EXPECTED_SHARDS + 1, Number.MAX_SAFE_INTEGER]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const rejected = await runSlowMerge({
        cwd: "/nonexistent",
        shards: "shards",
        expectedShards,
        receipt: ".superman-ci/merged.json",
        host,
        env: {},
      });
      expect(rejected.code).toBe(2);
      expect(rejected.stderr).toContain("--expected-shards");
      expect(rejected.receipt).toBeUndefined();
      expect(calls).toHaveLength(0);
    }
    for (const options of [
      { shardLegOrder: ["macos-arm64"] },
      { shardLegOrder: ["darwin-arm64", "linux-x64", "linux-arm64"] },
      { shardWeights: [1, 0] },
      { shardWeights: [1] },
    ]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const rejected = await runSlowMerge({
        cwd: "/nonexistent",
        shards: "shards",
        expectedShards: 2,
        receipt: ".superman-ci/merged.json",
        host,
        env: {},
        ...options,
      });
      expect(rejected.code).toBe(2);
      expect(rejected.receipt).toBeUndefined();
      expect(calls).toHaveLength(0);
    }
    for (const options of [
      { shardLegOrder: "linux-x64" as unknown as readonly string[] },
      { shardWeights: "1,1" as unknown as readonly number[] },
    ]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const rejected = await runSlowMerge({
        cwd: "/nonexistent",
        shards: "shards",
        expectedShards: 2,
        receipt: ".superman-ci/merged.json",
        host,
        env: {},
        ...options,
      });
      expect(rejected.code).toBe(2);
      expect(rejected.stderr).toMatch(
        /--shard-(?:leg must be a list of canonical legs|weights must be a list of positive finite numbers)/,
      );
      expect(rejected.receipt).toBeUndefined();
      expect(calls).toHaveLength(0);
    }
    for (const options of [{ shards: "" }, { receipt: "" }, { shards: "bad\u0001path" }]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const rejected = await runSlowMerge({
        cwd: "/nonexistent",
        shards: "shards",
        expectedShards: 2,
        receipt: ".superman-ci/merged.json",
        host,
        env: {},
        ...options,
      });
      expect(rejected.code).toBe(2);
      expect(rejected.stderr).toContain("unsafe path");
      expect(calls).toHaveLength(0);
    }
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const result = await runSlowMerge({
      cwd: fixture.cwd,
      base: fixture.baseSha,
      shards: fixture.shardsDir,
      expectedShards: 2,
      receipt: ".superman-ci/merged.json",
      host: rememberingGitHost(),
      env: fixture.env,
      now: () => new Date(FIXED_NOW_MS),
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.receipt).toBe(slowMergedPath(fixture));
    expectSchemaValid(readSlowMerged(fixture));
  });
});

describe("superman gate slow-merge mutation coverage", () => {
  test("validates strict slow shard filenames, index bounds, filename alignment, and entry inspection", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    const reset = (): void => writeSlowShards(fixture);
    reset();
    writeFileSync(join(fixture.shardsDir, "xg6-slow-shard-0.json"), "{}", "utf8");
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /unexpected extra file xg6-slow-shard-0\.json/,
    });
    reset();
    writeFileSync(join(fixture.shardsDir, "g6-slow-shard-2.json.bak"), JSON.stringify(fixture.receipts[0]), "utf8");
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /unexpected extra file g6-slow-shard-2\.json\.bak/,
    });
    reset();
    writeFileSync(join(fixture.shardsDir, "g6-slow-shard-1abc.json"), "{}", "utf8");
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /unexpected extra file g6-slow-shard-1abc\.json/,
    });
    reset();
    writeFileSync(join(fixture.shardsDir, "g6-slow-shard-2.json"), JSON.stringify(fixture.receipts[0]), "utf8");
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /extra shard file g6-slow-shard-2\.json with shard index 2 \(expected 0\.\.1\)/,
    });
    reset();
    writeFileSync(join(fixture.shardsDir, "g6-slow-shard-0.json"), JSON.stringify(fixture.receipts[1]), "utf8");
    writeFileSync(join(fixture.shardsDir, "g6-slow-shard-1.json"), JSON.stringify(fixture.receipts[0]), "utf8");
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /slow shard file g6-slow-shard-0\.json shardIndex 1 does not match filename index 0/,
    });
    reset();
    chmodSync(fixture.shardsDir, 0o444);
    try {
      const inspected = await runSlowMergeCli(fixture);
      expect(inspected.code).toBe(2);
      expect(inspected.stderr).toMatch(/gate slow-merge: cannot inspect shard entry g6-slow-shard-0\.json: /);
      expect(inspected.receipt).toBeUndefined();
    } finally {
      chmodSync(fixture.shardsDir, 0o755);
    }
  });

  test("validates critical evidence when policy declares no critical cases or IDs are malformed, duplicated, or undeclared", async () => {
    const ids = CRITICAL_CASES.map((item) => item.id);
    const emptyPolicy = setupSlowFixture({ k: 2, critical: [] });
    const resetEmpty = (mutate: (shard: Record<string, unknown>) => void): void => {
      writeSlowShards(emptyPolicy, (_index, receipt) => {
        mutate(qualityShard(receipt));
        return receipt;
      });
    };
    resetEmpty((shard) => {
      delete shard.criticalCases;
      delete shard.criticalCaseIds;
    });
    await expectSlowPass(emptyPolicy);
    resetEmpty((shard) => {
      delete shard.criticalCases;
      shard.criticalCaseIds = [];
    });
    await expectSlowPass(emptyPolicy);
    const emptyRefusals: Array<[RegExp, (shard: Record<string, unknown>) => void]> = [
      [
        /undeclared critical acceptance case id x/,
        (s) => {
          delete s.criticalCases;
          s.criticalCaseIds = ["x"];
        },
      ],
      [
        /critical acceptance case IDs must be a string array/,
        (s) => {
          delete s.criticalCases;
          s.criticalCaseIds = "bad";
        },
      ],
      [
        /critical acceptance case IDs must be a string array/,
        (s) => {
          delete s.criticalCases;
          s.criticalCaseIds = [""];
        },
      ],
      [
        /critical acceptance case IDs must be a string array/,
        (s) => {
          delete s.criticalCases;
          s.criticalCaseIds = [1];
        },
      ],
      [
        /critical acceptance case IDs must be a string array/,
        (s) => {
          delete s.criticalCases;
          s.criticalCaseIds = [{ length: 1 }];
        },
      ],
    ];
    for (const [pattern, mutate] of emptyRefusals) {
      resetEmpty(mutate);
      expectSlowRefusal(await runSlowMergeCli(emptyPolicy), emptyPolicy, { pattern, kind: "critical-survivor" });
    }
    resetEmpty((shard) => {
      shard.criticalCases = [];
      delete shard.criticalCaseIds;
    });
    await expectSlowPass(emptyPolicy);
    resetEmpty((shard) => {
      shard.criticalCases = [];
      shard.criticalCaseIds = ["x"];
    });
    expectSlowRefusal(await runSlowMergeCli(emptyPolicy), emptyPolicy, {
      pattern: /undeclared critical acceptance case id x/,
      kind: "critical-survivor",
    });

    const fixture = setupSlowFixture({ k: 2 });
    const reset = (mutate: (shard: Record<string, unknown>) => void): void => {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) mutate(qualityShard(receipt));
        return receipt;
      });
    };
    const refusedIds: Array<[RegExp, unknown]> = [
      [/critical acceptance case IDs must be a string array/, "bad"],
      [/critical acceptance case IDs must be a string array/, [1]],
      [/critical acceptance case IDs must be a string array/, [""]],
      [/critical acceptance case IDs must be a string array/, [{ length: 1 }]],
      [/duplicate critical acceptance case id policy-selection-and-result-completeness/, [...ids, ids[0]]],
      [/undeclared critical acceptance case id extra/, [...ids, "extra"]],
    ];
    for (const [pattern, criticalCaseIds] of refusedIds) {
      reset((shard) => {
        shard.criticalCaseIds = criticalCaseIds;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern, kind: "critical-survivor" });
    }
  });

  test("enforces slow shard metadata, counts, weights, deadlines, and optional fields", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture, (_index, receipt) => {
      const shard = qualityShard(receipt);
      shard.totalMutants = 10;
      shard.excluded = 0;
      delete shard.ownedBytes;
      delete shard.wave;
      delete receipt.exitCode;
      const results = receipt.results as Array<Record<string, unknown>>;
      results.push({ gate: "G8", status: "pass" });
      return receipt;
    });
    await expectSlowPass(fixture);

    const cases: Array<{ pattern: RegExp; mutate: (shard: Record<string, unknown>) => void }> = [
      { pattern: /shardWeights null disagrees/, mutate: (shard) => setNested(shard, "shardWeights", null) },
      { pattern: /shardWeights \[1\] disagrees/, mutate: (shard) => setNested(shard, "shardWeights", [1]) },
      {
        pattern: /totalMutants disagrees with quality\.shard counts/,
        mutate: (shard) => setNested(shard, "totalMutants", 11),
      },
      { pattern: /excluded disagrees with quality\.shard counts/, mutate: (shard) => setNested(shard, "excluded", 1) },
      {
        pattern: /deadlineMs must be strictly below 8100000/,
        mutate: (shard) => setNested(shard, "deadlineMs", 135 * 60_000),
      },
      {
        pattern: /quality\.shard\.notMeasured must be sorted and unique/,
        mutate: (shard) => setNested(shard, "notMeasured", ["src/z.ts", "src/a.ts"]),
      },
    ];
    for (const entry of cases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(qualityShard(receipt));
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: entry.pattern });
    }

    for (const pattern of [/exactly one passing G6/i]) {
      for (const results of [
        [{ gate: "G8", status: "pass" }],
        [
          { gate: "G6", status: "pass" },
          { gate: "G6", status: "pass" },
        ],
        [{ gate: "G6", status: "n/a" }],
      ]) {
        writeSlowShards(fixture, (index, receipt) => {
          if (index === 1) setNested(receipt, "results", results);
          return receipt;
        });
        expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern });
      }
    }

    const verdictCases: Array<{
      verdict: string;
      results: Array<Record<string, unknown>>;
      stderr: string;
    }> = [
      {
        verdict: "fail",
        results: [
          { gate: "G8", status: "pass", reason: "earlier pass" },
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "shard timed out" },
        ],
        stderr: "G6: slow merge incomplete: slow shard 1 failed or cancelled: shard timed out\n",
      },
      {
        verdict: "fail",
        results: [{ gate: "G6", status: "deferred", reason: "waiting capacity" }],
        stderr: "G6: slow merge incomplete: slow shard 1 failed or cancelled: waiting capacity\n",
      },
      {
        verdict: "pass",
        results: [{ gate: "G6", status: "pass" }],
        stderr: "G6: slow merge incomplete: slow shard 1 must record verdict partial-feedback, not pass: pass\n",
      },
    ];
    for (const entry of verdictCases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) {
          setNested(receipt, "verdict", entry.verdict);
          setNested(receipt, "results", entry.results);
        }
        return receipt;
      });
      const result = await runSlowMergeCli(fixture);
      expectSlowRefusal(result, fixture, { pattern: /verdict|failed or cancelled/i });
      expect(result.stderr).toBe(entry.stderr);
    }
  });
});

describe("superman gate slow-merge mutation coverage provenance and git behavior", () => {
  test("enforces ownership partitions, runtime fingerprints, tightening lists, and tool consensus", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "tightening" });
    const shard0Owned = (fixture.partition.shards[0] as MutationShardPartition["shards"][number]).files;
    const shard1Owned = (fixture.partition.shards[1] as MutationShardPartition["shards"][number]).files;
    const swapA = shard0Owned[0] as string;
    const swapB = shard1Owned[0] as string;
    const swapped0 = [...shard0Owned.filter((file) => file !== swapA), swapB].sort();
    const swapped1 = [...shard1Owned.filter((file) => file !== swapB), swapA].sort();
    writeSlowShards(fixture, (index, receipt) => {
      const shard = qualityShard(receipt);
      const owned = index === 0 ? swapped0 : swapped1;
      setNested(shard, "ownedFiles", owned);
      setNested(shard, "changedOwnedFiles", fixture.expectedChanged.filter((file) => owned.includes(file)).sort());
      setNested(shard, "newOwnedFiles", fixture.expectedAdded.filter((file) => owned.includes(file)).sort());
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /ownedFiles do not match the recomputed/,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index !== 1) return receipt;
      const shard = qualityShard(receipt);
      const original = shard.notMeasured as string[];
      const truncated = original.slice(0, -1);
      setNested(shard, "notMeasured", truncated);
      const results = receipt.results as Array<Record<string, unknown>>;
      setNested(results[0] as Record<string, unknown>, "notMeasured", [...truncated]);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /notMeasured does not complement ownedFiles/,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setNested(runtimeIdentityOf(receipt), "typescript", "5.9.3");
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /runtimeIdentity profile disagrees with shard 0/,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(qualityShard(receipt), "changedOwnedFiles", ["src/b.ts", "src/a.ts"]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /changedOwnedFiles must be sorted and unique/,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(qualityShard(receipt), "newOwnedFiles", ["src/new.ts", "src/a.ts"]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /newOwnedFiles must be sorted and unique/,
    });

    const ownerNew = fixture.partition.shards.findIndex((shard) => shard.files.includes("src/new.ts"));
    const otherOwner = ownerNew === 0 ? 1 : 0;
    writeSlowShards(fixture, (index, receipt) => {
      if (index === otherOwner) setNested(qualityShard(receipt), "newOwnedFiles", ["src/new.ts"]);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /newOwnedFiles contains unowned file src\/new\.ts/,
    });

    const ownerOwned = (fixture.partition.shards[ownerNew] as MutationShardPartition["shards"][number]).files;
    const ownedNotNew = ownerOwned.find((file) => file !== "src/new.ts") as string;
    writeSlowShards(fixture, (index, receipt) => {
      if (index === ownerNew) setNested(qualityShard(receipt), "newOwnedFiles", [ownedNotNew]);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /newOwnedFiles contains unexpected new file/,
    });

    const toolsFixture = setupSlowFixture({ k: 2, scenario: "tightening" });
    writeSlowShards(toolsFixture, (index, receipt) => {
      const tools = receipt.tools as Record<string, unknown>;
      if (index === 0) tools.trivy = "0.77.0";
      if (index === 1) tools.trivy = "0.76.0";
      return receipt;
    });
    await expectSlowPass(toolsFixture);
  });

  test("orders missing tightening provenance deterministically from repository trees", async () => {
    const before = {
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
      "src/c.ts": "export const c = 3;\n",
    };
    const after = {
      "src/a.ts": "export const a = 1;\nexport const aa = 2;\n",
      "src/b.ts": "export const b = 2;\nexport const bb = 3;\n",
      "src/c.ts": "export const c = 3;\n",
      "src/new-a.ts": "export const na = 4;\n",
      "src/new-b.ts": "export const nb = 5;\n",
    };
    const fixture = setupSlowFixture({
      k: 2,
      scenario: "tightening",
      sourcesBefore: before,
      sourcesAfter: after,
      expectedChanged: ["src/a.ts", "src/b.ts"],
      expectedAdded: ["src/new-a.ts", "src/new-b.ts"],
    });
    const rule = (items: string[]): FakeGitRule[] => [
      { match: `ls-tree -r --name-only -z ${fixture.sha}`, nulItems: items },
    ];
    writeSlowShards(fixture, (_index, receipt) => {
      setNested(qualityShard(receipt), "changedOwnedFiles", []);
      return receipt;
    });
    const changedEnv = fakeGitEnv(
      fixture.env,
      rule(["src/b.ts", "src/new-b.ts", "src/new-a.ts", "src/a.ts", "src/c.ts"]),
    );
    expectSlowRefusal(await runSlowMergeCli(fixture, { env: changedEnv }), fixture, {
      pattern: /tightening changedOwnedFiles incomplete; missing src\/a\.ts, src\/b\.ts$/m,
    });

    writeSlowShards(fixture, (_index, receipt) => {
      setNested(qualityShard(receipt), "newOwnedFiles", []);
      return receipt;
    });
    const addedEnv = fakeGitEnv(
      fixture.env,
      rule(["src/new-b.ts", "src/new-a.ts", "src/a.ts", "src/b.ts", "src/c.ts"]),
    );
    expectSlowRefusal(await runSlowMergeCli(fixture, { env: addedEnv }), fixture, {
      pattern: /tightening newOwnedFiles incomplete; missing src\/new-a\.ts, src\/new-b\.ts$/m,
    });
  });

  test("derives the tightening base from merge-base and refuses git failures", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "tightening" });
    writeSlowShards(fixture);
    const evaluatedBase = fakeGitEnv(fixture.env, [{ match: "merge-base", stdout: `${fixture.sha}\n` }]);
    expectSlowRefusal(await runSlowMergeCli(fixture, { env: evaluatedBase }), fixture, {
      pattern: /contains unexpected (?:changed|new) file/,
    });
    const failedBase = fakeGitEnv(fixture.env, [{ match: "merge-base", stdout: "ignored\n", status: 1 }]);
    expectSlowRefusal(await runSlowMergeCli(fixture, { env: failedBase }), fixture, {
      pattern: /merge-base could not be resolved/,
      kind: "incomplete-report",
    });
    const whitespaceBase = fakeGitEnv(fixture.env, [{ match: "merge-base", stdout: " \n" }]);
    expectSlowRefusal(await runSlowMergeCli(fixture, { env: whitespaceBase }), fixture, {
      pattern: /merge-base could not be resolved/,
      kind: "incomplete-report",
    });
    const overflowBase = fakeGitEnv(fixture.env, [{ match: "merge-base", overflow: true }]);
    const overflow = await runSlowMergeCli(fixture, { env: overflowBase });
    expect(overflow.code).toBe(2);
    expect(overflow.stderr).toMatch(/gate slow-merge: git merge-base: spawn git ENOBUFS/);
    expect(overflow.receipt).toBeUndefined();
  });

  test("refuses policy load failures, tool-error inspection, and unwanted tightening derivation", async () => {
    const missingProfiles = setupSlowFixture({
      k: 2,
      scenario: "proposed",
      sharedOverrides: { ".superman/ci/execution-profiles.json": null },
    });
    writeSlowShards(missingProfiles);
    const receipt = expectSlowRefusal(await runSlowMergeCli(missingProfiles), missingProfiles, {
      pattern: /execution-profiles\.json is missing/,
      kind: "policy-refusal",
    });
    expect(receipt).toMatchObject({
      baseSha: missingProfiles.baseSha,
      headSha: missingProfiles.sha,
      branch: missingProfiles.branch,
    });

    const inspectionFixture = setupSlowFixture({ k: 2, scenario: "proposed" });
    writeSlowShards(inspectionFixture);
    const failedTreeEnv = fakeGitEnv(inspectionFixture.env, [{ match: "ls-tree -r -z", status: 1 }]);
    const inspectionFailure = await runSlowMergeCli(inspectionFixture, { env: failedTreeEnv });
    expect(inspectionFailure.code).toBe(2);
    expect(inspectionFailure.stderr).toMatch(/gate slow-merge: G6: failed to read Git tree at /);
    expect(inspectionFailure.receipt).toBeUndefined();

    const proposedFixture = setupSlowFixture({ k: 2, scenario: "proposed" });
    writeSlowShards(proposedFixture);
    const diffEnv = fakeGitEnv(proposedFixture.env, [{ match: "diff --name-only", status: 1 }]);
    await expectSlowPass(proposedFixture, { env: diffEnv });
  });
});

describe("superman gate slow-merge mutation coverage runtime and CLI", () => {
  test("refuses unsupported own runtime platforms while preserving process globals", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const savedArch = Object.getOwnPropertyDescriptor(process, "arch");
    try {
      Object.defineProperty(process, "platform", { value: "aix", configurable: true });
      Object.defineProperty(process, "arch", { value: "ppc64", configurable: true });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
        pattern: /runtime platform aix-ppc64 is not a supported self-hosted leg/,
        kind: "policy-refusal",
      });
    } finally {
      if (savedPlatform) Object.defineProperty(process, "platform", savedPlatform);
      if (savedArch) Object.defineProperty(process, "arch", savedArch);
    }
  });

  test("refuses own deno runtime without a probed node version", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const binDir = mkdtempSync(join(tmpdir(), "superman-slow-bad-node-"));
    tempDirs.push(binDir);
    const fakeNode = join(binDir, "node");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 1\n", "utf8");
    chmodSync(fakeNode, 0o755);
    const result = await withFakeDenoRuntime(() =>
      runSlowMergeCli(fixture, { env: { ...fixture.env, SUPERMAN_NODE_BIN: fakeNode } }),
    );
    expectSlowRefusal(result, fixture, {
      pattern: /own runtimeIdentity requires real nodeHost evidence/,
      kind: "policy-refusal",
    });
  });

  test("treats each GitHub CI signal independently and resolves the push branch without HEAD_REF", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const signals: Array<Record<string, string | undefined>> = [
      { GITHUB_ACTIONS: "true" },
      { GITHUB_EVENT_PATH: "/nonexistent/event.json" },
      { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_EVENT_NAME: "push" },
    ];
    for (const signal of signals) {
      expectSlowRefusal(await runSlowMergeCli(fixture, { env: { ...fixture.env, ...signal } }), fixture, {
        pattern: /missing CI pull-request identity evidence/,
        kind: "policy-refusal",
      });
    }

    const pushFixture = setupSlowFixture({ k: 2, branch: "main", scenario: "proposed" });
    writeSlowShards(pushFixture);
    detachHead(pushFixture.cwd);
    const defaultDetachedEnv: Record<string, string | undefined> = {
      ...pushFixture.env,
      HEAD_REF: undefined,
      GITHUB_HEAD_REF: undefined,
      GITHUB_REF: "refs/heads/main",
    };
    const pushReceipt = expectSlowRefusal(
      await runSlowMergeCli(pushFixture, {
        env: {
          ...defaultDetachedEnv,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_SHA: pushFixture.sha,
        },
      }),
      pushFixture,
      { pattern: /cannot classify PR kind: branch "main"/, kind: "policy-refusal" },
    );
    expect(pushReceipt).toMatchObject({
      baseSha: pushFixture.baseSha,
      headSha: pushFixture.sha,
      branch: "main",
    });

    const nonPushReceipt = expectSlowRefusal(
      await runSlowMergeCli(pushFixture, {
        env: { ...defaultDetachedEnv, GITHUB_EVENT_NAME: "workflow_dispatch" },
      }),
      pushFixture,
      { pattern: /cannot classify PR kind: Unknown PR kind for branch ""/ },
    );
    expect(nonPushReceipt.branch).toBeUndefined();

    const headRefFixture = setupSlowFixture({ k: 2, scenario: "proposed" });
    writeSlowShards(headRefFixture);
    detachHead(headRefFixture.cwd);
    await expectSlowPass(headRefFixture, {
      env: { ...headRefFixture.env, GITHUB_HEAD_REF: undefined },
    });
  });

  test("reports positive elapsed durations for success and failure receipts", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    let reads = 0;
    const receipt = await expectSlowPass(fixture, {
      now: () => {
        reads += 1;
        return reads === 1 ? FIXED_NOW_MS : FIXED_NOW_MS + 2500;
      },
    });
    expect(receipt.durationMs).toBe(2500);
    expect(receipt.startedAt).toBe(new Date(FIXED_NOW_MS).toISOString());

    const failing = setupSlowFixture({ k: 2 });
    writeSlowShards(failing);
    rmSync(join(failing.shardsDir, "g6-slow-shard-1.json"));
    reads = 0;
    const failure = await runSlowMergeCli(failing, {
      now: () => {
        reads += 1;
        return reads === 1 ? FIXED_NOW_MS : FIXED_NOW_MS + 3500;
      },
    });
    const failedReceipt = expectSlowRefusal(failure, failing, { pattern: /missing shard 1 of 2/ });
    expect(failedReceipt.durationMs).toBe(3500);
    expect(failedReceipt.startedAt).toBe(new Date(FIXED_NOW_MS).toISOString());
  });

  test("turns receipt write failures into exit code 2 for success and failure receipts", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    let successCalls = 0;
    const successResult = await runSlowMergeCli(fixture, {
      now: () => {
        successCalls += 1;
        if (successCalls === 2) mkdirSync(slowMergedPath(fixture), { recursive: true });
        return FIXED_NOW_MS + 1000;
      },
    });
    expect(successResult.code).toBe(2);
    expect(successResult.stdout).toBe("");
    expect(successResult.stderr).toMatch(/gate slow-merge: cannot write receipt: /);
    expect(successResult.receipt).toBeUndefined();

    const failing = setupSlowFixture({ k: 2 });
    writeSlowShards(failing);
    rmSync(join(failing.shardsDir, "g6-slow-shard-1.json"));
    let failureCalls = 0;
    const failureResult = await runSlowMergeCli(failing, {
      now: () => {
        failureCalls += 1;
        if (failureCalls === 2) mkdirSync(slowMergedPath(failing), { recursive: true });
        return FIXED_NOW_MS + 1000;
      },
    });
    expect(failureResult.code).toBe(2);
    expect(failureResult.stdout).toBe("");
    expect(failureResult.stderr).toMatch(/gate slow-merge: cannot write receipt: /);
    expect(failureResult.receipt).toBeUndefined();
  });

  test("rethrows unexpected clock and receipt-path errors to the CLI guard", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    let calls = 0;
    const clockFailure = await runSlowMergeCli(fixture, {
      now: () => {
        calls += 1;
        if (calls === 2) throw new Error("clock failure");
        return FIXED_NOW_MS;
      },
    });
    expect(clockFailure.code).toBe(2);
    expect(clockFailure.stdout).toBe("");
    expect(clockFailure.stderr).toBe("gate slow-merge: tool failure\n");
    expect(clockFailure.receipt).toBeUndefined();

    const lockedFixture = setupSlowFixture({ k: 2 });
    writeSlowShards(lockedFixture);
    const lockedDir = join(lockedFixture.cwd, "locked");
    mkdirSync(lockedDir);
    chmodSync(lockedDir, 0o000);
    try {
      const receiptFailure = await run(
        [
          "gate",
          "slow-merge",
          "--base",
          lockedFixture.baseSha,
          "--shards",
          lockedFixture.shardsDir,
          "--expected-shards",
          "2",
          "--receipt",
          "locked/merged.json",
        ],
        { cwd: lockedFixture.cwd, host: rememberingGitHost(), env: lockedFixture.env, now: () => FIXED_NOW_MS },
      );
      expect(receiptFailure.code).toBe(2);
      expect(receiptFailure.stdout).toBe("");
      expect(receiptFailure.stderr).toBe("gate slow-merge: tool failure\n");
      expect(receiptFailure.receipt).toBeUndefined();
    } finally {
      chmodSync(lockedDir, 0o755);
    }
  });

  test("accepts tightening score equal to the candidate floor", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "tightening", candidateRatchetScore: 80 });
    writeSlowShards(fixture);
    const receipt = await expectSlowPass(fixture);
    expect(receipt.quality).toMatchObject({
      lane: "slow",
      mode: "tightening",
      ratchetOk: true,
      score: 80,
    });
  });
});

describe("superman gate slow-merge mutation coverage branch classification and dirty CI identity", () => {
  test("classifies configured ticket templates, chores, unknown branches, and main branches", async () => {
    const configDocument = JSON.parse(
      configTemplate({
        appId: 42,
        appSlug: "acme-agent",
        approver: "octo",
        repo: "acme/widgets",
        requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "g6-slow", app: "github-actions" }],
      }),
    ) as Record<string, unknown>;
    configDocument.branches = { spec: "spec/{slug}", ticket: "ticket/{slug}-{nn}.x" };
    const customTicket = setupSlowFixture({
      k: 2,
      scenario: "tightening",
      branch: "ticket/slow-104.x",
      sharedOverrides: { "superman.config.json": JSON.stringify(configDocument, null, 2) },
    });
    writeSlowShards(customTicket);
    const ticketReceipt = await expectSlowPass(customTicket);
    expect(ticketReceipt.prKind).toBe("ticket");

    const chore = setupSlowFixture({ k: 2, scenario: "tightening", branch: "chore/skills-abc" });
    writeSlowShards(chore);
    const choreReceipt = await expectSlowPass(chore);
    expect(choreReceipt.prKind).toBe("chore");

    const unknown = setupSlowFixture({ k: 2, scenario: "tightening", branch: "feature/unknown" });
    writeSlowShards(unknown);
    expectSlowRefusal(await runSlowMergeCli(unknown), unknown, {
      pattern: /cannot classify PR kind: Unknown PR kind for branch "feature\/unknown"/,
      kind: "policy-refusal",
    });

    const main = setupSlowFixture({ k: 2, scenario: "proposed", branch: "main" });
    writeSlowShards(main);
    expectSlowRefusal(await runSlowMergeCli(main), main, {
      pattern: /cannot classify PR kind: branch "main"/,
      kind: "policy-refusal",
    });
  });

  test("updates dirty-before-merge identity and PR kind from CI evidence", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "proposed", ci: true });
    writeSlowShards(fixture);
    writeFileSync(join(fixture.cwd, "dirty-before-ci.txt"), "dirty", "utf8");
    const receipt = expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /checkout dirty before merge/,
      kind: "policy-refusal",
    });
    expect(receipt).toMatchObject({
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
      branch: fixture.branch,
      prKind: fixture.prKind,
      inputIntegrity: {
        status: "fail",
        scope: "whole-tree",
        reason: "whole-tree dirty before merge",
      },
    });
  });
});
