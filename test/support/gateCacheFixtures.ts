import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SafetyLedgerSummary } from "../../src/affected/types.ts";

const CACHE_ENTRY_SCHEMA_VALUE = "superman.gate-cache-entry/1" as const;

type FixtureGate = "G2-typecheck" | "G2-test" | "G3" | "G5" | "G10";
type FixtureTier = "local" | "actions" | "remote";
type FixtureRefKind = "local" | "main" | "pr";
type FixtureCorpusScope = "target-scope" | "full-corpus";

type FixtureChecker = { name: string; version: string; contentDigest: string };

type FixtureKeyInput = {
  gate: FixtureGate;
  target: string;
  argv: string[];
  checkerIdentity: FixtureChecker;
  tools: Record<string, FixtureChecker>;
  policyHash: string;
  executionIdentity: {
    os: string;
    arch: string;
    platform: string;
    provider: string;
    profilePolicyHash: string;
    runnerSoftware: string;
    imageIdentity?: { version?: string; digest: string };
    hostCharacteristics: {
      kernel: string;
      libc?: string;
      cpu: string;
      virtualization: string;
      nativeToolInventoryHash: string;
    };
  };
  runtimeIdentity: {
    engine: "deno" | "node";
    version: string;
    channel: string;
    launchForm: "source" | "compiled";
    hostExecutableDigest: string;
    nodeToolHostVersion?: string;
    nodeToolHostDigest?: string;
    realNodeHostVerified?: boolean;
    v8Version: string;
    bundledCheckerVersion: string;
    declarationsDigest: string;
    effectiveConfigDigest: string;
    capabilityPolicyDigest: string;
    envPolicyDigest: string;
    assetsDigest: string;
    profileApproved: boolean;
  };
  os: string;
  arch: string;
  env: Record<string, string | undefined>;
  inputs: {
    sources: Record<string, string>;
    tests: Record<string, string>;
    fixtures: Record<string, string>;
    dependencies: Record<string, string>;
    configFiles: Record<string, string>;
    runtimeAssets: Record<string, string>;
    complete: boolean;
    incompleteReason?: string;
  };
  comparisonInputs: {
    corpusScope: FixtureCorpusScope;
    baseSha?: string;
    corpusFilesDigest?: string;
  };
};

type FixtureAttempt = {
  runId: string;
  attempt: number;
  workerId?: string;
  branch: string;
  refKind: FixtureRefKind;
  sha: string;
  repo: string;
};

type FixtureCacheEntry = {
  schema: typeof CACHE_ENTRY_SCHEMA_VALUE;
  key: string;
  innerKeyDigest: string;
  gate: FixtureGate;
  target: string;
  tier: FixtureTier;
  namespace: string;
  producerRefKind: FixtureRefKind;
  producerBranch: string;
  producerSha: string;
  producerRunId: string;
  producerAttempt: number;
  producerWorkerId?: string;
  corpusScope: FixtureCorpusScope;
  repo: string;
  recordedAt: string;
  result: {
    status: "pass";
    toolVersion?: string;
    metrics?: Record<string, number>;
    advisories?: Record<string, unknown>;
  };
};

export function sha(ch: string): string {
  return `sha256-${ch.repeat(64)}`;
}

export function makeEd25519Keys(): { publicKeyPem: string; privateKeyPem: string } {
  const pair = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

export function writeFixtureFile(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

export function healthyLedger(overrides: Partial<SafetyLedgerSummary> = {}): SafetyLedgerSummary {
  return {
    state: "on",
    selectionMissRate: 0,
    cacheQuarantines: [],
    ...overrides,
  };
}

export function makeKeyInput(overrides: Partial<FixtureKeyInput> = {}): FixtureKeyInput {
  return {
    gate: "G2-test",
    target: "pkg:a",
    argv: ["pnpm", "exec", "vitest", "run", "test/a.test.ts"],
    checkerIdentity: { name: "vitest", version: "5.0.5", contentDigest: sha("1") },
    tools: { vitest: { name: "vitest", version: "5.0.5", contentDigest: sha("1") } },
    policyHash: sha("2"),
    executionIdentity: {
      os: "linux",
      arch: "x64",
      platform: "linux-x64",
      provider: "self-hosted",
      profilePolicyHash: sha("3"),
      runnerSoftware: "actions-runner@2.322.0",
      imageIdentity: { version: "ubuntu-24.04", digest: sha("4") },
      hostCharacteristics: {
        kernel: "6.8.0",
        libc: "glibc-2.39",
        cpu: "x86_64",
        virtualization: "none",
        nativeToolInventoryHash: sha("5"),
      },
    },
    runtimeIdentity: {
      engine: "deno",
      version: "2.9.8",
      channel: "stable",
      launchForm: "source",
      hostExecutableDigest: sha("6"),
      nodeToolHostVersion: "26.5.0",
      nodeToolHostDigest: sha("7"),
      realNodeHostVerified: true,
      v8Version: "13.5",
      bundledCheckerVersion: "7.1.0-beta",
      declarationsDigest: sha("8"),
      effectiveConfigDigest: sha("9"),
      capabilityPolicyDigest: sha("a"),
      envPolicyDigest: sha("b"),
      assetsDigest: sha("c"),
      profileApproved: true,
    },
    os: "linux",
    arch: "x64",
    env: { NODE_ENV: "test", CI: "true", UNRELATED: "drop-me" },
    inputs: {
      sources: { "src/a.ts": sha("d") },
      tests: { "test/a.test.ts": sha("e") },
      fixtures: {},
      dependencies: { "pnpm-lock.yaml": sha("f") },
      configFiles: { "vitest.config.ts": sha("0") },
      runtimeAssets: {},
      complete: true,
    },
    comparisonInputs: {
      corpusScope: "target-scope",
      baseSha: "1".repeat(40),
    },
    ...overrides,
  };
}

export function makeAttempt(overrides: Partial<FixtureAttempt> = {}): FixtureAttempt {
  return {
    runId: "run-100",
    attempt: 1,
    workerId: "worker-alpha",
    branch: "ticket/cache-work",
    refKind: "pr",
    sha: "a".repeat(40),
    repo: "r3dlex/superman",
    ...overrides,
  };
}

export function makeCacheEntry(key: string, overrides: Partial<FixtureCacheEntry> = {}): FixtureCacheEntry {
  return {
    schema: CACHE_ENTRY_SCHEMA_VALUE,
    key,
    innerKeyDigest: key,
    gate: "G2-test",
    target: "pkg:a",
    tier: "local",
    namespace: "local",
    producerRefKind: "local",
    producerBranch: "ticket/cache-work",
    producerSha: "a".repeat(40),
    producerRunId: "run-100",
    producerAttempt: 1,
    producerWorkerId: "worker-alpha",
    corpusScope: "target-scope",
    repo: "r3dlex/superman",
    recordedAt: "2026-12-08T00:00:00.000Z",
    result: { status: "pass", toolVersion: "5.0.5", metrics: { tests: 3 }, advisories: { note: "ok" } },
    ...overrides,
  };
}
