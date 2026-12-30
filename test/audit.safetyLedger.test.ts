import { sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { computeAffectedPolicyHash, resolveSafetyLedger } from "../src/affected/safetyLedger.ts";
import { executeCachedGateCheck } from "../src/cache/executor.ts";
import { parseEd25519PrivateKey, parseEd25519PublicKey } from "../src/cache/remoteSigning.ts";
import type { RemoteFetch, RemoteFetchResponse } from "../src/cache/remoteTransport.ts";
import {
  type LatestTrustedAuditIdentity,
  SAFETY_LEDGER_ENVELOPE_SCHEMA,
  signSafetyLedgerEnvelope,
  validateSafetyLedgerExecutionBinding,
  validateSafetyLedgerPayload,
  validateSafetyLedgerRuntimeBinding,
  verifySafetyLedgerEnvelope,
} from "../src/cache/safetyLedgerEnvelope.ts";
import {
  buildRemoteSafetyLedgerLocation,
  createRemoteSafetyLedgerReader,
  publishSignedSafetyLedger,
  validateReceiptIdentities,
} from "../src/cache/safetyLedgerWriter.ts";
import { prepareStageGateCache, resolveRepoSafetyLedger } from "../src/cache/stageContext.ts";
import { canonicalJson } from "../src/canonicalJson.ts";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { createReceipt } from "../src/receipt.ts";
import { affectedTestConfig, cleanAffectedEnv, inMemoryDiff } from "./support/affectedEnv.ts";
import {
  AUDIT_NOW,
  AUDIT_NOW_MS,
  AUDIT_REPO,
  makeApprovedWriterProfiles,
  makeApprovedWriterRuntimes,
  makeExpectedProducerRun,
  makeLatestTrustedAudit,
  makeLedgerExecutionBinding,
  makeLedgerRuntimeBinding,
  makeOperatorSeparation,
  makeSafetyLedgerPayload,
  makeWriterContext,
  makeWriterProvenance,
  signLedgerFixtureWith,
} from "./support/auditFixtures.ts";
import { responderHost } from "./support/execHost.ts";
import { makeAttempt, makeEd25519Keys, makeKeyInput, sha } from "./support/gateCacheFixtures.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const signLedgerFixture = (params: Parameters<typeof signLedgerFixtureWith>[1]) =>
  signLedgerFixtureWith(signSafetyLedgerEnvelope, params);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeJsonResponse(status: number, body: string, contentLength?: string): RemoteFetchResponse {
  return {
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-length" ? (contentLength ?? null) : null),
    },
    text: async () => body,
  };
}

function makeSignedConfig(publicKey: string) {
  return affectedTestConfig({
    providers: ["ts"],
    safetyLedgerMaxAgeHours: 48,
    missResetAt: null,
    cache: {
      local: true,
      actions: false,
      resetAt: null,
      remote: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey },
    },
  });
}

describe("signed safety ledger verification and freshness", () => {
  test("rejects a correctly signed safe ledger when a newer forge-verified trusted audit exists", async () => {
    const root = makeTempDir("superman-obsolete-ledger-");
    const keys = makeEd25519Keys();
    const config = makeSignedConfig(keys.publicKeyPem);
    const policyHash = computeAffectedPolicyHash(config.affected);
    const payload = makeSafetyLedgerPayload(policyHash);
    const { envelope, serialized } = signLedgerFixture({
      payload,
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const newerAudit = makeLatestTrustedAudit({
      runId: "101",
      runNumber: 11,
      commitSha: "b".repeat(40),
      completedAt: "2026-12-16T11:30:00.000Z",
    });

    const verified = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: newerAudit,
      repo: AUDIT_REPO,
      baseBranch: "main",
      maxAgeHours: 48,
      nowMs: AUDIT_NOW_MS,
      policyHash,
      activeProviders: ["ts"],
      missResetAt: null,
      cacheResetAt: null,
    });
    expect(verified.state).toBe("untrustworthy");
    expect(verified.reason).toContain("obsolete");

    const ledgerPath = join(root, "signed-ledger.json");
    writeFileSync(ledgerPath, serialized, "utf8");
    const ledgerOpts = {
      root,
      repo: AUDIT_REPO,
      baseBranch: "main",
      affected: config.affected,
      activeProviders: ["ts"],
      latestTrustedAudit: newerAudit,
      now: AUDIT_NOW,
      env: { SUPERMAN_SAFETY_LEDGER: ledgerPath },
    };
    const resolved = resolveRepoSafetyLedger(ledgerOpts);
    expect(resolved.state).toBe("untrustworthy");

    const model = await evaluateChangeModel({
      root,
      config,
      stage: "ci",
      affectedRequested: true,
      safetyLedger: resolved,
      diff: inMemoryDiff([{ path: "src/app.ts", status: "M" }], ["src/app.ts", "test/app.test.ts"]),
    });
    expect(model.mode).toBe("full");
    expect(model.forceFull?.group).toBe("safety-ledger");
    expect(model.execution.cacheReuseAllowed).toBe(false);
    expect(model.execution.uncachedFullRequired).toBe(true);
  });

  test("accepts a fresh validly signed safety ledger matching the latest forge-verified audit and scope", () => {
    const keys = makeEd25519Keys();
    const policyHash = sha("f");
    const payload = makeSafetyLedgerPayload(policyHash, {
      cacheQuarantines: ["G5", "G10", "G5"],
      reason: "healthy selection with G5 and G10 cache quarantine",
    });
    const { envelope } = signLedgerFixture({
      payload,
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(envelope.schema).toBe(SAFETY_LEDGER_ENVELOPE_SCHEMA);

    const verified = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      baseBranch: "main",
      maxAgeHours: 48,
      nowMs: AUDIT_NOW_MS,
      policyHash,
      activeProviders: ["ts"],
      missResetAt: null,
      cacheResetAt: null,
      expectedRuntime: makeLedgerRuntimeBinding(),
      expectedExecution: makeLedgerExecutionBinding(),
    });
    expect(verified).toEqual({
      state: "on",
      selectionMissRate: 0,
      cacheQuarantines: ["G10", "G5"],
      reason: "healthy selection with G5 and G10 cache quarantine",
    });
  });

  test("accepts a signed ledger at exactly 48 hours of age", () => {
    const keys = makeEd25519Keys();
    const policyHash = sha("f");
    const exactBoundary = "2026-12-14T12:00:00.000Z";
    const exactPayload = makeSafetyLedgerPayload(policyHash, {
      updatedAt: exactBoundary,
      audit: { ...makeSafetyLedgerPayload(policyHash).audit, completedAt: exactBoundary },
    });
    const exactSigned = signLedgerFixture({
      payload: exactPayload,
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      signedAt: exactBoundary,
    });
    expect(
      verifySafetyLedgerEnvelope(exactSigned.envelope, {
        trustedPublicKey: keys.publicKeyPem,
        latestTrustedAudit: makeLatestTrustedAudit({ completedAt: exactBoundary }),
        repo: AUDIT_REPO,
        nowMs: AUDIT_NOW_MS,
      }).state,
    ).toBe("on");
  });

  test("rejects a signed ledger one millisecond past 48 hours of age", () => {
    const keys = makeEd25519Keys();
    const policyHash = sha("f");
    const exactBoundary = "2026-12-14T12:00:00.000Z";
    const pastBoundary = "2026-12-14T11:59:59.999Z";
    const pastPayload = makeSafetyLedgerPayload(policyHash, {
      updatedAt: pastBoundary,
      audit: { ...makeSafetyLedgerPayload(policyHash).audit, completedAt: pastBoundary },
    });
    const pastSigned = signLedgerFixture({
      payload: pastPayload,
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      signedAt: exactBoundary,
    });
    const expired = verifySafetyLedgerEnvelope(pastSigned.envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit({ completedAt: pastBoundary }),
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(expired.state).toBe("untrustworthy");
    expect(expired.reason).toContain("expired");
  });

  test("accepts a signed ledger at exact 60-second future clock skew", () => {
    const keys = makeEd25519Keys();
    const skewBoundary = "2026-12-16T12:01:00.000Z";
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f")),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      signedAt: skewBoundary,
    });
    expect(
      verifySafetyLedgerEnvelope(envelope, {
        trustedPublicKey: keys.publicKeyPem,
        latestTrustedAudit: makeLatestTrustedAudit(),
        repo: AUDIT_REPO,
        nowMs: AUDIT_NOW_MS,
      }).state,
    ).toBe("on");
  });

  test("accepts a signed quarantined ledger that records unresolved incidents", () => {
    const keys = makeEd25519Keys();
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f"), { state: "quarantined", unresolvedIncidents: 2 }),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(
      verifySafetyLedgerEnvelope(envelope, {
        trustedPublicKey: keys.publicKeyPem,
        latestTrustedAudit: makeLatestTrustedAudit(),
        repo: AUDIT_REPO,
        nowMs: AUDIT_NOW_MS,
      }).state,
    ).toBe("quarantined");
  });

  test("rejects a freshly re-signed ledger whose underlying audit completion exceeds 48 hours", () => {
    const keys = makeEd25519Keys();
    const policyHash = sha("f");
    const oldAuditTime = "2026-12-14T11:00:00.000Z";
    const payload = makeSafetyLedgerPayload(policyHash, {
      updatedAt: "2026-12-16T11:00:00.000Z",
      audit: { ...makeSafetyLedgerPayload(policyHash).audit, completedAt: oldAuditTime },
    });
    const { envelope } = signLedgerFixture({
      payload,
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      signedAt: "2026-12-16T11:05:00.000Z",
    });
    const result = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit({ completedAt: oldAuditTime }),
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(result.state).toBe("untrustworthy");
    expect(result.reason).toContain("audit.completedAt expired");
  });

  test.each([
    {
      label: "missing latest audit identity",
      audit: undefined as LatestTrustedAuditIdentity | undefined,
      substr: "missing forge-verified latest trusted audit",
    },
    {
      label: "unverified remote latest pointer",
      audit: makeLatestTrustedAudit({ source: "remote-unverified" }),
      substr: "unverified remote latest pointer",
    },
    {
      label: "failed latest trusted audit",
      audit: makeLatestTrustedAudit({ conclusion: "failure" }),
      substr: "did not succeed",
    },
    {
      label: "newer audit runId",
      audit: makeLatestTrustedAudit({ runId: "101" }),
      substr: "obsolete",
    },
    {
      label: "newer audit attempt number",
      audit: makeLatestTrustedAudit({ attempt: 2 }),
      substr: "obsolete",
    },
    {
      label: "newer audit workflow",
      audit: makeLatestTrustedAudit({ workflow: ".github/workflows/nightly.yml" }),
      substr: "obsolete",
    },
    {
      label: "newer audit run number",
      audit: makeLatestTrustedAudit({ runNumber: 12 }),
      substr: "obsolete",
    },
    {
      label: "newer audit commit sha",
      audit: makeLatestTrustedAudit({ commitSha: "c".repeat(40) }),
      substr: "obsolete",
    },
    {
      label: "newer audit completed timestamp",
      audit: makeLatestTrustedAudit({ completedAt: "2026-12-16T11:00:00.000Z" }),
      substr: "obsolete",
    },
    {
      label: "empty audit workflow",
      audit: makeLatestTrustedAudit({ workflow: "" }),
      substr: "missing workflow or runId",
    },
    {
      label: "empty audit run id",
      audit: makeLatestTrustedAudit({ runId: "" }),
      substr: "missing workflow or runId",
    },
    {
      label: "zero audit attempt",
      audit: makeLatestTrustedAudit({ attempt: 0 }),
      substr: "invalid attempt or runNumber",
    },
    {
      label: "zero audit run number",
      audit: makeLatestTrustedAudit({ runNumber: 0 }),
      substr: "invalid attempt or runNumber",
    },
    {
      label: "invalid audit commit sha",
      audit: makeLatestTrustedAudit({ commitSha: "bad-sha" }),
      substr: "invalid commitSha",
    },
    {
      label: "expired latest audit timestamp",
      audit: makeLatestTrustedAudit({ completedAt: "2026-12-13T00:00:00.000Z" }),
      substr: "expired",
    },
    {
      label: "future latest audit timestamp",
      audit: makeLatestTrustedAudit({ completedAt: "2026-12-16T12:05:00.000Z" }),
      substr: "future-dated",
    },
  ])("verifySafetyLedgerEnvelope rejects $label", ({ audit, substr }) => {
    const keys = makeEd25519Keys();
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f")),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const result = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: audit,
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(result.state).toBe("untrustworthy");
    expect(result.reason).toContain(substr);
  });

  test.each([
    {
      label: "non-object envelope",
      mutate: () => "not-an-object",
      substr: "JSON object",
    },
    {
      label: "unsupported envelope schema",
      mutate: (env: Record<string, unknown>) => ({ ...env, schema: "superman.safety-ledger/99" }),
      substr: "unsupported safety ledger envelope schema",
    },
    {
      label: "unsupported signature algorithm",
      mutate: (env: Record<string, unknown>) => ({ ...env, algorithm: "RS256" }),
      substr: "unsupported safety ledger signature algorithm",
    },
    {
      label: "mismatched key id",
      mutate: (env: Record<string, unknown>) => ({ ...env, keyId: sha("0") }),
      substr: "keyId does not match",
    },
    {
      label: "missing signedAt timestamp",
      mutate: (env: Record<string, unknown>) => ({ ...env, signedAt: "" }),
      substr: "missing signedAt",
    },
    {
      label: "invalid signedAt timestamp",
      mutate: (env: Record<string, unknown>) => ({ ...env, signedAt: "not-a-date" }),
      substr: "invalid signedAt",
    },
    {
      label: "future-dated signedAt timestamp",
      mutate: (env: Record<string, unknown>) => ({ ...env, signedAt: "2026-12-16T12:02:00.000Z" }),
      substr: "future-dated",
    },
    {
      label: "expired signedAt timestamp",
      mutate: (env: Record<string, unknown>) => ({ ...env, signedAt: "2026-12-14T11:00:00.000Z" }),
      substr: "expired",
    },
    {
      label: "malformed base64 signature",
      mutate: (env: Record<string, unknown>) => ({ ...env, signature: "!!!bad!!!" }),
      substr: "malformed signature",
    },
    {
      label: "signature with leading junk",
      mutate: (env: Record<string, unknown>) => ({ ...env, signature: `!${String(env.signature)}` }),
      substr: "malformed signature",
    },
    {
      label: "signature with trailing junk",
      mutate: (env: Record<string, unknown>) => ({ ...env, signature: `${String(env.signature)}!` }),
      substr: "malformed signature",
    },
    {
      label: "invalid payload version in envelope",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        payload: { ...(env.payload as Record<string, unknown>), version: 2 },
      }),
      substr: "unsupported safety ledger payload version",
    },
    {
      label: "wrong byte-length signature",
      mutate: (env: Record<string, unknown>) => ({ ...env, signature: Buffer.alloc(32).toString("base64") }),
      substr: "signature length is invalid",
    },
    {
      label: "tampered payload after signing",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        payload: { ...(env.payload as Record<string, unknown>), windowPrCount: 999 },
      }),
      substr: "signature verification failed",
    },
    {
      label: "corrupted provenance object",
      mutate: (env: Record<string, unknown>) => ({ ...env, provenance: "bad" }),
      substr: "provenance must be an object",
    },
    {
      label: "provenance repo mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: { ...(env.provenance as Record<string, unknown>), repo: "other/repo" },
      }),
      substr: "provenance mismatches payload",
    },
    {
      label: "provenance branch mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: {
          ...(env.provenance as Record<string, unknown>),
          branch: "release",
          ref: "refs/heads/release",
        },
      }),
      substr: "provenance mismatches payload",
    },
    {
      label: "provenance commitSha mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: { ...(env.provenance as Record<string, unknown>), commitSha: "b".repeat(40) },
      }),
      substr: "provenance mismatches payload",
    },
    {
      label: "provenance artifactDigest mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: { ...(env.provenance as Record<string, unknown>), artifactDigest: sha("9") },
      }),
      substr: "provenance mismatches payload",
    },
    {
      label: "provenance execution mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: { ...(env.provenance as Record<string, unknown>), profileId: "other-profile" },
      }),
      substr: "provenance mismatches payload executionBinding",
    },
    {
      label: "provenance profilePolicyHash mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: { ...(env.provenance as Record<string, unknown>), profilePolicyHash: sha("0") },
      }),
      substr: "provenance mismatches payload executionBinding",
    },
    {
      label: "provenance platform mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: { ...(env.provenance as Record<string, unknown>), platform: "darwin-arm64" },
      }),
      substr: "provenance mismatches payload executionBinding",
    },
    {
      label: "provenance runtimeEngine mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: { ...(env.provenance as Record<string, unknown>), runtimeEngine: "node" },
      }),
      substr: "provenance mismatches payload runtimeIdentity",
    },
    {
      label: "provenance runtime mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: { ...(env.provenance as Record<string, unknown>), runtimeVersion: "2.9.9" },
      }),
      substr: "provenance mismatches payload runtimeIdentity",
    },
    {
      label: "provenance launchForm mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: { ...(env.provenance as Record<string, unknown>), runtimeLaunchForm: "compiled" },
      }),
      substr: "provenance mismatches payload runtimeIdentity",
    },
    {
      label: "provenance executableDigest mismatch",
      mutate: (env: Record<string, unknown>) => ({
        ...env,
        provenance: { ...(env.provenance as Record<string, unknown>), runtimeExecutableDigest: sha("0") },
      }),
      substr: "provenance mismatches payload runtimeIdentity",
    },
  ])("verifySafetyLedgerEnvelope rejects $label", ({ mutate, substr }) => {
    const keys = makeEd25519Keys();
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f")),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const result = verifySafetyLedgerEnvelope(mutate(envelope as unknown as Record<string, unknown>), {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(result.state).toBe("untrustworthy");
    expect(result.reason).toContain(substr);
  });

  test.each([
    {
      label: "wrong repo scope",
      payloadPatch: {},
      optsPatch: { repo: "other/repo" },
      substr: "repo mismatch",
    },
    {
      label: "wrong baseBranch scope",
      payloadPatch: {},
      optsPatch: { baseBranch: "release" },
      substr: "baseBranch mismatch",
    },
    {
      label: "wrong policyHash scope",
      payloadPatch: {},
      optsPatch: { policyHash: sha("0") },
      substr: "policyHash mismatch",
    },
    {
      label: "wrong missResetAt scope",
      payloadPatch: {},
      optsPatch: { missResetAt: "2026-12-15T00:00:00.000Z" },
      substr: "missResetAt mismatch",
    },
    {
      label: "wrong cacheResetAt scope",
      payloadPatch: {},
      optsPatch: { cacheResetAt: "2026-12-15T00:00:00.000Z" },
      substr: "cacheResetAt mismatch",
    },
    {
      label: "quarantined active provider",
      payloadPatch: { providerQuarantines: ["ts"] },
      optsPatch: { activeProviders: ["ts"] },
      substr: "quarantines active provider: ts",
    },
    {
      label: "inactive provider in map",
      payloadPatch: { providers: { ts: "off" as const } },
      optsPatch: { activeProviders: ["ts"] },
      substr: "provider ts is not active",
    },
    {
      label: "mismatched expected runtime",
      payloadPatch: {},
      optsPatch: { expectedRuntime: makeLedgerRuntimeBinding({ version: "2.9.9" }) },
      substr: "runtimeIdentity mismatches expected",
    },
    {
      label: "mismatched expected execution",
      payloadPatch: {},
      optsPatch: { expectedExecution: makeLedgerExecutionBinding({ platform: "darwin-arm64" }) },
      substr: "executionBinding mismatches expected",
    },
    {
      label: "unresolved incidents with state on",
      payloadPatch: { unresolvedIncidents: 1, state: "on" as const },
      optsPatch: {},
      substr: "cannot enable optimization while unresolved incidents exist",
    },
    {
      label: "expired payload updatedAt",
      payloadPatch: { updatedAt: "2026-12-14T10:00:00.000Z" },
      optsPatch: {},
      substr: "updatedAt expired",
    },
    {
      label: "invalid maxAgeHours above 48",
      payloadPatch: {},
      optsPatch: { maxAgeHours: 72 },
      substr: "invalid safety ledger maxAgeHours",
    },
    {
      label: "zero maxAgeHours",
      payloadPatch: {},
      optsPatch: { maxAgeHours: 0 },
      substr: "invalid safety ledger maxAgeHours",
    },
    {
      label: "non-finite clock timestamp",
      payloadPatch: {},
      optsPatch: { nowMs: Number.NaN },
      substr: "invalid verification clock timestamp",
    },
    {
      label: "invalid trusted public key",
      payloadPatch: {},
      optsPatch: { trustedPublicKey: "not-a-key" },
      substr: "PEM public key",
    },
  ])("verifySafetyLedgerEnvelope rejects $label", ({ payloadPatch, optsPatch, substr }) => {
    const keys = makeEd25519Keys();
    const policyHash = sha("f");
    const payload = makeSafetyLedgerPayload(policyHash, payloadPatch);
    const { envelope } = signLedgerFixture({
      payload,
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(envelope.schema).toBe(SAFETY_LEDGER_ENVELOPE_SCHEMA);
    const result = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      baseBranch: "main",
      maxAgeHours: 48,
      nowMs: AUDIT_NOW_MS,
      policyHash,
      activeProviders: ["ts"],
      missResetAt: null,
      cacheResetAt: null,
      ...optsPatch,
    });
    expect(result.state).toBe("untrustworthy");
    expect(result.reason).toContain(substr);
  });

  test("rejects a ledger signed with a different private key than the configured public key", () => {
    const keysA = makeEd25519Keys();
    const keysB = makeEd25519Keys();
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f")),
      privateKeyPem: keysA.privateKeyPem,
      publicKeyPem: keysA.publicKeyPem,
    });
    const verified = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keysB.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(verified.state).toBe("untrustworthy");
    expect(verified.reason).toContain("keyId does not match");
  });

  test.each([
    {
      label: "invalid signedAt timestamp",
      signedAt: "bad",
      payloadPatch: {},
      provPatch: {},
      keyMode: "same" as const,
      substr: "signedAt must be a valid UTC ISO timestamp",
    },
    {
      label: "unsupported payload version",
      signedAt: "2026-12-16T10:05:00.000Z",
      payloadPatch: { version: 2 as unknown as 1 },
      provPatch: {},
      keyMode: "same" as const,
      substr: "unsupported safety ledger payload version",
    },
    {
      label: "pull_request provenance event",
      signedAt: "2026-12-16T10:05:00.000Z",
      payloadPatch: {},
      provPatch: { eventName: "pull_request" as unknown as "push" },
      keyMode: "same" as const,
      substr: "eventName must be push or schedule",
    },
    {
      label: "mismatched provenance repo",
      signedAt: "2026-12-16T10:05:00.000Z",
      payloadPatch: {},
      provPatch: { repo: "other/repo" },
      keyMode: "same" as const,
      substr: "provenance mismatches payload",
    },
    {
      label: "malformed trustedPublicKey",
      signedAt: "2026-12-16T10:05:00.000Z",
      payloadPatch: {},
      provPatch: {},
      keyMode: "bad" as const,
      substr: "PEM public key",
    },
    {
      label: "mismatched signing key pair",
      signedAt: "2026-12-16T10:05:00.000Z",
      payloadPatch: {},
      provPatch: {},
      keyMode: "other" as const,
      substr: "signing key does not match configured publicKey",
    },
  ])("signSafetyLedgerEnvelope rejects $label", ({ signedAt, payloadPatch, provPatch, keyMode, substr }) => {
    const keysA = makeEd25519Keys();
    const keysB = makeEd25519Keys();
    const privA = parseEd25519PrivateKey(keysA.privateKeyPem);
    expect(privA.ok).toBe(true);
    if (!privA.ok) return;
    const payload = makeSafetyLedgerPayload(sha("f"), payloadPatch);
    const provenance = makeWriterProvenance(payload, provPatch);
    const trustedPublicKey =
      keyMode === "same" ? keysA.publicKeyPem : keyMode === "other" ? keysB.publicKeyPem : "bad-key";
    const result = signSafetyLedgerEnvelope({
      payload,
      provenance,
      privateKey: privA.key,
      privateKeyPublicId: privA.publicKeyId,
      trustedPublicKey,
      signedAt,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(substr);
  });
});

describe("safety ledger payload runtime and execution binding validation", () => {
  test.each([
    { label: "non-object runtime", value: null, substr: "must be an object" },
    { label: "node engine", value: { ...makeLedgerRuntimeBinding(), engine: "node" }, substr: "actual deno" },
    { label: "empty version", value: { ...makeLedgerRuntimeBinding(), version: "" }, substr: "missing version" },
    { label: "canary channel", value: { ...makeLedgerRuntimeBinding(), channel: "canary" }, substr: "stable channel" },
    {
      label: "unknown launchForm",
      value: { ...makeLedgerRuntimeBinding(), launchForm: "wasm" },
      substr: "invalid launchForm",
    },
    {
      label: "bad hostExecutableDigest",
      value: { ...makeLedgerRuntimeBinding(), hostExecutableDigest: "bad" },
      substr: "invalid hostExecutableDigest",
    },
    {
      label: "bad effectiveConfigDigest",
      value: { ...makeLedgerRuntimeBinding(), effectiveConfigDigest: "bad" },
      substr: "invalid effectiveConfigDigest",
    },
    {
      label: "bad capabilityPolicyDigest",
      value: { ...makeLedgerRuntimeBinding(), capabilityPolicyDigest: "bad" },
      substr: "invalid capabilityPolicyDigest",
    },
    {
      label: "bad declarationsDigest",
      value: { ...makeLedgerRuntimeBinding(), declarationsDigest: "bad" },
      substr: "invalid declarationsDigest",
    },
    {
      label: "bad toolsDigest",
      value: { ...makeLedgerRuntimeBinding(), toolsDigest: "bad" },
      substr: "invalid toolsDigest",
    },
    {
      label: "empty nodeToolHostVersion",
      value: { ...makeLedgerRuntimeBinding(), nodeToolHostVersion: "" },
      substr: "invalid nodeToolHostVersion",
    },
    {
      label: "bad nodeToolHostDigest",
      value: { ...makeLedgerRuntimeBinding(), nodeToolHostDigest: "bad" },
      substr: "invalid nodeToolHostDigest",
    },
    {
      label: "unverified node compat host",
      value: { ...makeLedgerRuntimeBinding(), realNodeHostVerified: false },
      substr: "unverified Node compatibility host",
    },
    {
      label: "node version without verification",
      value: {
        ...makeLedgerRuntimeBinding(),
        nodeToolHostVersion: "26.15.0",
        nodeToolHostDigest: undefined,
        realNodeHostVerified: undefined,
      },
      substr: "realNodeHostVerified=true",
    },
    {
      label: "node digest without verification",
      value: {
        ...makeLedgerRuntimeBinding(),
        nodeToolHostVersion: undefined,
        nodeToolHostDigest: sha("7"),
        realNodeHostVerified: undefined,
      },
      substr: "realNodeHostVerified=true",
    },
    {
      label: "compiled missing compiledIdentity",
      value: { ...makeLedgerRuntimeBinding(), launchForm: "compiled" },
      substr: "compiled runtimeIdentity requires",
    },
    {
      label: "source carrying compiledIdentity",
      value: {
        ...makeLedgerRuntimeBinding(),
        compiledIdentity: {
          denortDigest: sha("1"),
          compilerDigest: sha("2"),
          buildInputsDigest: sha("3"),
          artifactDigest: sha("4"),
        },
      },
      substr: "cannot carry compiledIdentity",
    },
  ])("validateSafetyLedgerRuntimeBinding rejects $label", ({ value, substr }) => {
    expect(validateSafetyLedgerRuntimeBinding(value)).toContain(substr);
  });

  test("validateSafetyLedgerRuntimeBinding accepts deno runtime when Node tool host fields are omitted", () => {
    const noNodeHost = makeLedgerRuntimeBinding({
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
      realNodeHostVerified: undefined,
    });
    expect(validateSafetyLedgerRuntimeBinding(noNodeHost)).toBeUndefined();
  });

  test("validateSafetyLedgerRuntimeBinding accepts compiled deno runtime with all digests", () => {
    const compiled = makeLedgerRuntimeBinding({
      launchForm: "compiled",
      compiledIdentity: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
    });
    expect(validateSafetyLedgerRuntimeBinding(compiled, compiled)).toBeUndefined();
  });

  test.each([
    { label: "non-object execution", value: null, substr: "must be an object" },
    {
      label: "missing profileId",
      value: { ...makeLedgerExecutionBinding(), profileId: "" },
      substr: "missing profileId",
    },
    {
      label: "bad profilePolicyHash",
      value: { ...makeLedgerExecutionBinding(), profilePolicyHash: "bad" },
      substr: "invalid profilePolicyHash",
    },
    { label: "missing platform", value: { ...makeLedgerExecutionBinding(), platform: "" }, substr: "missing platform" },
    {
      label: "missing runnerSoftware",
      value: { ...makeLedgerExecutionBinding(), runnerSoftware: "" },
      substr: "missing runnerSoftware",
    },
    {
      label: "unverified access boundary",
      value: { ...makeLedgerExecutionBinding(), accessVerified: false },
      substr: "verified access boundary",
    },
    {
      label: "existing-image missing imageDigest",
      value: { ...makeLedgerExecutionBinding(), environmentKind: "existing-image", nativeInventoryHash: undefined },
      substr: "valid imageDigest",
    },
    {
      label: "existing-image with nativeInventoryHash",
      value: {
        ...makeLedgerExecutionBinding(),
        environmentKind: "existing-image",
        imageDigest: sha("c"),
        nativeInventoryHash: sha("9"),
      },
      substr: "cannot carry nativeInventoryHash",
    },
    {
      label: "existing-native with imageDigest",
      value: { ...makeLedgerExecutionBinding(), imageDigest: sha("c") },
      substr: "cannot carry imageDigest",
    },
    {
      label: "existing-native missing inventory hash",
      value: { ...makeLedgerExecutionBinding(), nativeInventoryHash: undefined },
      substr: "valid nativeInventoryHash",
    },
    {
      label: "invalid environmentKind",
      value: { ...makeLedgerExecutionBinding(), environmentKind: "disposable-vm" },
      substr: "invalid environmentKind",
    },
  ])("validateSafetyLedgerExecutionBinding rejects $label", ({ value, substr }) => {
    expect(validateSafetyLedgerExecutionBinding(value)).toContain(substr);
  });

  test("validateSafetyLedgerExecutionBinding accepts existing-image profile with valid imageDigest", () => {
    const img = makeLedgerExecutionBinding({
      environmentKind: "existing-image",
      imageDigest: sha("c"),
      nativeInventoryHash: undefined,
    });
    expect(validateSafetyLedgerExecutionBinding(img, img)).toBeUndefined();
  });

  test.each([
    { label: "non-object payload", patch: null, substr: "must be an object" },
    { label: "wrong ledgerKind", patch: { ledgerKind: "broad-mutation" }, substr: "optimization-safety" },
    { label: "missing repo", patch: { repo: "" }, substr: "missing repo" },
    { label: "missing baseBranch", patch: { baseBranch: "" }, substr: "missing baseBranch" },
    { label: "invalid state", patch: { state: "unknown" }, substr: "invalid safety ledger state" },
    { label: "invalid updatedAt", patch: { updatedAt: "bad" }, substr: "invalid updatedAt" },
    { label: "invalid policyHash", patch: { policyHash: "bad" }, substr: "invalid policyHash" },
    { label: "bad providerQuarantines", patch: { providerQuarantines: [""] }, substr: "providerQuarantines" },
    { label: "bad cacheQuarantines", patch: { cacheQuarantines: [123] }, substr: "cacheQuarantines" },
    { label: "out-of-range miss rate", patch: { selectionMissRate: 1.5 }, substr: "selectionMissRate" },
    { label: "negative miss rate", patch: { selectionMissRate: -0.1 }, substr: "selectionMissRate" },
    { label: "NaN miss rate", patch: { selectionMissRate: Number.NaN }, substr: "selectionMissRate" },
    { label: "string miss rate", patch: { selectionMissRate: "0" }, substr: "selectionMissRate" },
    { label: "negative windowPrCount", patch: { windowPrCount: -1 }, substr: "windowPrCount" },
    { label: "negative unresolvedIncidents", patch: { unresolvedIncidents: -1 }, substr: "unresolvedIncidents" },
    {
      label: "negative unavailableSelfHosted",
      patch: { unavailableSelfHostedAttempts: -1 },
      substr: "unavailableSelfHostedAttempts",
    },
    { label: "non-object audit binding", patch: { audit: null }, substr: "audit binding must be an object" },
    {
      label: "missing audit workflow",
      patch: { audit: { ...makeSafetyLedgerPayload(sha("f")).audit, workflow: "" } },
      substr: "missing workflow",
    },
    {
      label: "missing audit runId",
      patch: { audit: { ...makeSafetyLedgerPayload(sha("f")).audit, runId: "" } },
      substr: "missing runId",
    },
    {
      label: "zero audit attempt",
      patch: { audit: { ...makeSafetyLedgerPayload(sha("f")).audit, attempt: 0 } },
      substr: "invalid attempt",
    },
    {
      label: "zero audit runNumber",
      patch: { audit: { ...makeSafetyLedgerPayload(sha("f")).audit, runNumber: 0 } },
      substr: "invalid runNumber",
    },
    {
      label: "bad audit commitSha",
      patch: { audit: { ...makeSafetyLedgerPayload(sha("f")).audit, commitSha: "xyz" } },
      substr: "invalid commitSha",
    },
    {
      label: "bad audit completedAt",
      patch: { audit: { ...makeSafetyLedgerPayload(sha("f")).audit, completedAt: "bad" } },
      substr: "invalid completedAt",
    },
    {
      label: "bad audit artifactDigest",
      patch: { audit: { ...makeSafetyLedgerPayload(sha("f")).audit, artifactDigest: "bad" } },
      substr: "invalid artifactDigest",
    },
    { label: "non-object providers", patch: { providers: [] }, substr: "providers must be an object" },
    { label: "bad provider status", patch: { providers: { ts: "bad" } }, substr: "invalid status for ts" },
    { label: "non-object providerIncidence", patch: { providerIncidence: [] }, substr: "providerIncidence must be" },
    {
      label: "non-object provider stat",
      patch: { providerIncidence: { ts: null } },
      substr: "providerIncidence for ts must be",
    },
    {
      label: "non-integer prCount in incidence",
      patch: { providerIncidence: { ts: { prCount: 1.5, affectedPrCount: 1, missPrCount: 0, rate: 0 } } },
      substr: "invalid counts",
    },
    {
      label: "negative prCount in incidence",
      patch: { providerIncidence: { ts: { prCount: -1, affectedPrCount: 0, missPrCount: 0, rate: null } } },
      substr: "invalid counts",
    },
    {
      label: "negative affectedPrCount",
      patch: { providerIncidence: { ts: { prCount: 5, affectedPrCount: -1, missPrCount: 0, rate: 0 } } },
      substr: "invalid counts",
    },
    {
      label: "negative missPrCount",
      patch: { providerIncidence: { ts: { prCount: 5, affectedPrCount: 2, missPrCount: -1, rate: 0 } } },
      substr: "invalid counts",
    },
    {
      label: "affectedPrCount exceeding prCount",
      patch: { providerIncidence: { ts: { prCount: 2, affectedPrCount: 3, missPrCount: 0, rate: 0 } } },
      substr: "invalid counts",
    },
    {
      label: "missPrCount exceeding affected",
      patch: { providerIncidence: { ts: { prCount: 5, affectedPrCount: 2, missPrCount: 3, rate: 0.5 } } },
      substr: "invalid counts",
    },
    {
      label: "non-null rate for zero affected",
      patch: { providerIncidence: { ts: { prCount: 5, affectedPrCount: 0, missPrCount: 0, rate: 0 } } },
      substr: "invalid rate",
    },
    {
      label: "string provider incidence rate",
      patch: { providerIncidence: { ts: { prCount: 5, affectedPrCount: 2, missPrCount: 1, rate: "0.5" } } },
      substr: "invalid rate",
    },
    {
      label: "NaN provider incidence rate",
      patch: { providerIncidence: { ts: { prCount: 5, affectedPrCount: 2, missPrCount: 1, rate: Number.NaN } } },
      substr: "invalid rate",
    },
    {
      label: "negative provider incidence rate",
      patch: { providerIncidence: { ts: { prCount: 5, affectedPrCount: 2, missPrCount: 1, rate: -0.1 } } },
      substr: "invalid rate",
    },
    {
      label: "provider incidence rate above 1",
      patch: { providerIncidence: { ts: { prCount: 5, affectedPrCount: 2, missPrCount: 1, rate: 1.1 } } },
      substr: "invalid rate",
    },
    { label: "invalid missResetAt", patch: { missResetAt: "bad" }, substr: "invalid missResetAt" },
    {
      label: "future-dated missResetAt",
      patch: { missResetAt: "2026-12-16T12:05:00.000Z" },
      substr: "missResetAt is future-dated",
    },
    {
      label: "future-dated cacheResetAt",
      patch: { cacheResetAt: "2026-12-16T12:05:00.000Z" },
      substr: "cacheResetAt is future-dated",
    },
    { label: "non-array recoveryActivations", patch: { recoveryActivations: {} }, substr: "must be an array" },
    {
      label: "non-object recovery activation",
      patch: { recoveryActivations: [null] },
      substr: "non-object entry",
    },
    {
      label: "invalid recovery activation kind",
      patch: { recoveryActivations: [{ kind: "other" }] },
      substr: "kind must be selection or cache",
    },
    {
      label: "missing recovery target",
      patch: { recoveryActivations: [{ kind: "selection", target: "" }] },
      substr: "missing target",
    },
    {
      label: "invalid recovery activatedAt",
      patch: { recoveryActivations: [{ kind: "selection", target: "ts", activatedAt: "bad" }] },
      substr: "invalid activatedAt",
    },
    {
      label: "future recovery activatedAt",
      patch: { recoveryActivations: [{ kind: "selection", target: "ts", activatedAt: "2026-12-16T12:05:00.000Z" }] },
      substr: "activatedAt is future-dated",
    },
    {
      label: "invalid recovery fixCommitSha",
      patch: {
        recoveryActivations: [
          { kind: "selection", target: "ts", activatedAt: "2026-12-16T11:00:00.000Z", fixCommitSha: "x" },
        ],
      },
      substr: "invalid fixCommitSha",
    },
    {
      label: "missing recovery reviewRef",
      patch: {
        recoveryActivations: [
          {
            kind: "selection",
            target: "ts",
            activatedAt: "2026-12-16T11:00:00.000Z",
            fixCommitSha: "a".repeat(40),
            reviewRef: "",
          },
        ],
      },
      substr: "missing reviewRef",
    },
    {
      label: "invalid recovery receiptSha",
      patch: {
        recoveryActivations: [
          {
            kind: "selection",
            target: "ts",
            activatedAt: "2026-12-16T11:00:00.000Z",
            fixCommitSha: "a".repeat(40),
            reviewRef: "PR #1",
            evidenceReceiptSha: "x",
          },
        ],
      },
      substr: "invalid evidenceReceiptSha",
    },
    {
      label: "invalid recovery evaluatedSha",
      patch: {
        recoveryActivations: [
          {
            kind: "selection",
            target: "ts",
            activatedAt: "2026-12-16T11:00:00.000Z",
            fixCommitSha: "a".repeat(40),
            reviewRef: "PR #1",
            evidenceReceiptSha: "b".repeat(40),
            evaluatedSha: "x",
          },
        ],
      },
      substr: "invalid evaluatedSha",
    },
    {
      label: "empty recovery fixtures",
      patch: {
        recoveryActivations: [
          {
            kind: "selection",
            target: "ts",
            activatedAt: "2026-12-16T11:00:00.000Z",
            fixCommitSha: "a".repeat(40),
            reviewRef: "PR #1",
            evidenceReceiptSha: "b".repeat(40),
            evaluatedSha: "c".repeat(40),
            conformanceFixtures: [],
          },
        ],
      },
      substr: "requires conformanceFixtures",
    },
    {
      label: "missing recovery newModelHash",
      patch: {
        recoveryActivations: [
          {
            kind: "selection",
            target: "ts",
            activatedAt: "2026-12-16T11:00:00.000Z",
            fixCommitSha: "a".repeat(40),
            reviewRef: "PR #1",
            evidenceReceiptSha: "b".repeat(40),
            evaluatedSha: "c".repeat(40),
            conformanceFixtures: ["test/a.test.ts"],
            newModelHash: "",
          },
        ],
      },
      substr: "missing newModelHash",
    },
  ])("validateSafetyLedgerPayload rejects $label", ({ patch, substr }) => {
    const raw = patch === null ? null : { ...makeSafetyLedgerPayload(sha("f")), ...patch };
    expect(validateSafetyLedgerPayload(raw, AUDIT_NOW_MS)).toContain(substr);
  });

  test("validateSafetyLedgerPayload accepts null selectionMissRate", () => {
    const payload = makeSafetyLedgerPayload(sha("f"), { selectionMissRate: null });
    expect(validateSafetyLedgerPayload(payload, AUDIT_NOW_MS)).toBeUndefined();
  });

  test("validateSafetyLedgerPayload accepts missResetAt at exact 60-second clock skew", () => {
    const payload = makeSafetyLedgerPayload(sha("f"), { missResetAt: "2026-12-16T12:01:00.000Z" });
    expect(validateSafetyLedgerPayload(payload, AUDIT_NOW_MS)).toBeUndefined();
  });

  test("validateSafetyLedgerPayload accepts cacheResetAt at exact 60-second clock skew", () => {
    const payload = makeSafetyLedgerPayload(sha("f"), { cacheResetAt: "2026-12-16T12:01:00.000Z" });
    expect(validateSafetyLedgerPayload(payload, AUDIT_NOW_MS)).toBeUndefined();
  });

  test("validateSafetyLedgerPayload accepts providerIncidence with zero affected PRs and null rate", () => {
    const payload = makeSafetyLedgerPayload(sha("f"), {
      providerIncidence: {
        ts: { prCount: 10, affectedPrCount: 0, missPrCount: 0, rate: null },
      },
    });
    expect(validateSafetyLedgerPayload(payload, AUDIT_NOW_MS)).toBeUndefined();
  });

  test("validateSafetyLedgerPayload accepts providerIncidence with rate 1 when all affected PRs missed", () => {
    const payload = makeSafetyLedgerPayload(sha("f"), {
      providerIncidence: {
        elixir: { prCount: 10, affectedPrCount: 5, missPrCount: 5, rate: 1 },
      },
    });
    expect(validateSafetyLedgerPayload(payload, AUDIT_NOW_MS)).toBeUndefined();
  });

  test("validateSafetyLedgerPayload accepts a cache recovery activation at exact 60-second clock skew", () => {
    const payload = makeSafetyLedgerPayload(sha("f"), {
      recoveryActivations: [
        {
          kind: "cache",
          target: "G5",
          activatedAt: "2026-12-16T12:01:00.000Z",
          fixCommitSha: "a".repeat(40),
          reviewRef: "PR #55",
          evidenceReceiptSha: "b".repeat(40),
          evaluatedSha: "c".repeat(40),
          conformanceFixtures: ["test/gateCache.invalidation.test.ts"],
          newModelHash: sha("e"),
        },
      ],
    });
    expect(validateSafetyLedgerPayload(payload, AUDIT_NOW_MS)).toBeUndefined();
  });

  test("validateSafetyLedgerPayload accepts selectionMissRate of 1", () => {
    const payload = makeSafetyLedgerPayload(sha("f"), { selectionMissRate: 1 });
    expect(validateSafetyLedgerPayload(payload, AUDIT_NOW_MS)).toBeUndefined();
  });

  test("validateSafetyLedgerPayload accepts a valid selection recovery activation", () => {
    const payload = makeSafetyLedgerPayload(sha("f"), {
      recoveryActivations: [
        {
          kind: "selection",
          target: "ts",
          activatedAt: "2026-12-16T11:30:00.000Z",
          fixCommitSha: "a".repeat(40),
          reviewRef: "PR #56",
          evidenceReceiptSha: "b".repeat(40),
          evaluatedSha: "c".repeat(40),
          conformanceFixtures: ["test/a.test.ts"],
          newModelHash: sha("e"),
        },
      ],
    });
    expect(validateSafetyLedgerPayload(payload, AUDIT_NOW_MS)).toBeUndefined();
  });

  test.each([
    { label: "NaN clock timestamp", nowMs: Number.NaN },
    { label: "infinite clock timestamp", nowMs: Number.POSITIVE_INFINITY },
  ])("validateSafetyLedgerPayload rejects $label", ({ nowMs }) => {
    expect(validateSafetyLedgerPayload(makeSafetyLedgerPayload(sha("f")), nowMs)).toContain(
      "invalid verification clock timestamp",
    );
  });

  test("verifySafetyLedgerEnvelope rejects a NaN clock timestamp before inspecting the envelope", () => {
    const keys = makeEd25519Keys();
    const res = verifySafetyLedgerEnvelope(null, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      nowMs: Number.NaN,
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toBe("invalid verification clock timestamp");
  });

  test.each([
    { label: "mismatched provenance runId", patch: { runId: "999" } },
    { label: "mismatched provenance attempt", patch: { attempt: 2 } },
  ])("signSafetyLedgerEnvelope rejects $label", ({ patch }) => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"));
    const key = parseEd25519PrivateKey(keys.privateKeyPem);
    expect(key.ok).toBe(true);
    if (!key.ok) return;
    const res = signSafetyLedgerEnvelope({
      payload,
      provenance: makeWriterProvenance(payload, patch),
      privateKey: key.key,
      privateKeyPublicId: key.publicKeyId,
      trustedPublicKey: keys.publicKeyPem,
      signedAt: "2026-12-16T11:00:00.000Z",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("provenance mismatches payload repository or audit identity");
  });

  test.each([
    { label: "mismatched provenance runId", patch: { runId: "999" } },
    { label: "mismatched provenance attempt", patch: { attempt: 2 } },
  ])("verifySafetyLedgerEnvelope rejects a signed envelope with $label", ({ patch }) => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"));
    const priv = parseEd25519PrivateKey(keys.privateKeyPem);
    const pub = parseEd25519PublicKey(keys.publicKeyPem);
    expect(priv.ok && pub.ok).toBe(true);
    if (!priv.ok || !pub.ok) return;
    const unsigned = {
      schema: SAFETY_LEDGER_ENVELOPE_SCHEMA,
      algorithm: "Ed25519" as const,
      keyId: pub.keyId,
      signedAt: "2026-12-16T11:00:00.000Z",
      payload,
      provenance: makeWriterProvenance(payload, patch),
    };
    const signature = sign(null, Buffer.from(canonicalJson(unsigned), "utf8"), priv.key).toString("base64");
    const res = verifySafetyLedgerEnvelope(
      { ...unsigned, signature },
      {
        trustedPublicKey: keys.publicKeyPem,
        latestTrustedAudit: makeLatestTrustedAudit(),
        repo: AUDIT_REPO,
        nowMs: AUDIT_NOW_MS,
      },
    );
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("provenance mismatches payload repository or audit identity");
  });

  test("signSafetyLedgerEnvelope returns failure when cryptographic signing throws", () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"));
    const pub = parseEd25519PublicKey(keys.publicKeyPem);
    expect(pub.ok).toBe(true);
    if (!pub.ok) return;
    const res = signSafetyLedgerEnvelope({
      payload,
      provenance: makeWriterProvenance(payload),
      privateKey: pub.key,
      privateKeyPublicId: pub.keyId,
      trustedPublicKey: keys.publicKeyPem,
      signedAt: "2026-12-16T11:00:00.000Z",
    });
    expect(res).toEqual({ ok: false, reason: "safety ledger envelope signing failed" });
  });

  test("verifySafetyLedgerEnvelope returns untrustworthy when canonical verification throws", () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"));
    const { envelope } = signLedgerFixture({
      payload,
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const unserializable = {
      ...envelope,
      payload: { ...payload, extraBigInt: 1n },
    };
    const res = verifySafetyLedgerEnvelope(unserializable, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("signature verification failed");
  });

  test.each([
    { label: "star wildcard quarantine", providerQuarantines: ["*"] },
    { label: "all wildcard quarantine", providerQuarantines: ["all"] },
  ])("verifySafetyLedgerEnvelope rejects $label while optimization state is on", ({ providerQuarantines }) => {
    const keys = makeEd25519Keys();
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f"), { state: "on", providerQuarantines }),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const res = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("wildcard provider quarantine");
  });

  test("verifySafetyLedgerEnvelope allows non-wildcard providerQuarantines for an inactive provider while state is on", () => {
    const keys = makeEd25519Keys();
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f"), {
        state: "on",
        providers: { ts: "on", elixir: "quarantined" },
        providerQuarantines: ["elixir"],
      }),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const res = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      activeProviders: ["ts"],
      nowMs: AUDIT_NOW_MS,
    });
    expect(res.state).toBe("on");
  });

  test("verifySafetyLedgerEnvelope allows wildcard providerQuarantines when state is quarantined", () => {
    const keys = makeEd25519Keys();
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f"), { state: "quarantined", providerQuarantines: ["*"] }),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const res = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(res.state).toBe("quarantined");
  });

  test("verifySafetyLedgerEnvelope rejects an invalid artifactDigest on latestTrustedAudit", () => {
    const keys = makeEd25519Keys();
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f")),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const res = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit({ artifactDigest: "bad-digest" }),
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("invalid artifactDigest");
  });

  test("verifySafetyLedgerEnvelope rejects a mismatched latestTrustedAudit artifactDigest", () => {
    const keys = makeEd25519Keys();
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f")),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const res = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit({ artifactDigest: sha("0") }),
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("obsolete relative to latest trusted audit");
  });

  test("verifySafetyLedgerEnvelope accepts a matching latestTrustedAudit artifactDigest", () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"));
    const { envelope } = signLedgerFixture({
      payload,
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const res = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit({ artifactDigest: payload.audit.artifactDigest }),
      repo: AUDIT_REPO,
      nowMs: AUDIT_NOW_MS,
    });
    expect(res.state).toBe("on");
  });
});

describe("trusted safety ledger writer and remote reader", () => {
  test("buildRemoteSafetyLedgerLocation builds the scoped objectKey and url for a valid location", () => {
    const res = buildRemoteSafetyLedgerLocation({
      baseUrl: "https://r2.example.test/bucket",
      bucketPrefix: "superman/prod",
      repo: "acme/widgets",
      runId: "100",
      attempt: 1,
    });
    expect(res).toEqual({
      ok: true,
      objectKey: "superman/prod/v1/acme/widgets/safety-ledger/100-1.json",
      url: "https://r2.example.test/bucket/superman/prod/v1/acme/widgets/safety-ledger/100-1.json",
    });
  });

  test.each([
    { label: "unsafe prefix", repo: "acme/widgets", prefix: "../escape", runId: "100", attempt: 1 },
    { label: "bad repo format", repo: "bad repo", prefix: "superman", runId: "100", attempt: 1 },
    { label: "leading space in repo", repo: " acme/widgets", prefix: "superman", runId: "100", attempt: 1 },
    { label: "trailing space in repo", repo: "acme/widgets ", prefix: "superman", runId: "100", attempt: 1 },
    { label: "dot repo segment", repo: "./widgets", prefix: "superman", runId: "100", attempt: 1 },
    { label: "dotdot repo segment", repo: "acme/..", prefix: "superman", runId: "100", attempt: 1 },
    { label: "unsafe runId", repo: "acme/widgets", prefix: "superman", runId: "../100", attempt: 1 },
    { label: "dot runId", repo: "acme/widgets", prefix: "superman", runId: ".", attempt: 1 },
    { label: "dotdot runId", repo: "acme/widgets", prefix: "superman", runId: "..", attempt: 1 },
    { label: "zero attempt", repo: "acme/widgets", prefix: "superman", runId: "100", attempt: 0 },
  ])("buildRemoteSafetyLedgerLocation rejects $label", ({ repo, prefix, runId, attempt }) => {
    const res = buildRemoteSafetyLedgerLocation({
      baseUrl: "https://r2.example.test/bucket",
      bucketPrefix: prefix,
      repo,
      runId,
      attempt,
    });
    expect(res.ok).toBe(false);
  });

  test("publishSignedSafetyLedger signs and uploads a verified safety ledger through the trusted writer boundary", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"));
    const puts: { url: string; body?: string; auth?: string }[] = [];
    const fetchFn: RemoteFetch = async (url, init) => {
      puts.push({ url, body: init.body, auth: init.headers.authorization });
      return makeJsonResponse(200, "");
    };
    const outcome = await publishSignedSafetyLedger({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "AKIAWRITE",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "SECRETWRITE",
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      fetchFn,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.objectKey).toBe("superman/v1/acme/widgets/safety-ledger/100-1.json");
    expect(puts).toHaveLength(1);
    expect(puts[0]?.auth).toContain("AWS4-HMAC-SHA256");

    const verified = verifySafetyLedgerEnvelope(JSON.parse(outcome.serialized), {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      baseBranch: "main",
      nowMs: AUDIT_NOW_MS,
      policyHash: sha("f"),
    });
    expect(verified.state).toBe("on");
  });

  test("publishSignedSafetyLedger supports offline signing when publishRemote is false", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), {
      executionBinding: makeLedgerExecutionBinding({
        profileId: "darwin-arm64-native",
        profilePolicyHash: sha("a"),
        platform: "darwin-arm64",
      }),
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext({ role: "cache-writer" }),
      env: {
        SUPERMAN_JOB_ROLE: "cache-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.objectKey).toBeUndefined();
  });

  test("publishSignedSafetyLedger accepts an approved existing-image execution profile", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), {
      executionBinding: makeLedgerExecutionBinding({
        profileId: "linux-arm64-image",
        profilePolicyHash: sha("b"),
        platform: "linux-arm64",
        environmentKind: "existing-image",
        imageDigest: sha("c"),
        nativeInventoryHash: undefined,
      }),
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  test.each([
    {
      label: "non-writer job role",
      patch: { writerContext: makeWriterContext({ role: "pr-gates" }) },
      kind: "role-refused",
      substr: "non-writer role",
    },
    {
      label: "source execution enabled in env",
      patch: { envPatch: { SUPERMAN_SOURCE_EXECUTION: "true" } },
      kind: "role-refused",
      substr: "source-execution",
    },
    {
      label: "missing operator separation",
      patch: { operatorSeparation: makeOperatorSeparation({ credentialSeparationVerified: false }) },
      kind: "provenance-refused",
      substr: "operator credential-separation",
    },
    {
      label: "artifact digest mismatch",
      patch: { actualArtifactDigest: sha("9") },
      kind: "provenance-refused",
      substr: "artifact digest mismatch",
    },
    {
      label: "invalid artifact digest",
      patch: { actualArtifactDigest: "bad" },
      kind: "provenance-refused",
      substr: "valid sha256 digest",
    },
    {
      label: "mismatched expectedRun eventName",
      patch: { expectedRunPatch: { eventName: "push" as const } },
      kind: "provenance-refused",
      substr: "eventName mismatches",
    },
    {
      label: "mismatched expectedRun ref",
      patch: { expectedRunPatch: { ref: "refs/heads/other" } },
      kind: "provenance-refused",
      substr: "does not match",
    },
    {
      label: "incomplete expectedRun repo",
      patch: { expectedRunPatch: { repo: "" } },
      kind: "provenance-refused",
      substr: "incomplete",
    },
    {
      label: "zero expectedRun attempt",
      patch: { expectedRunPatch: { attempt: 0 } },
      kind: "provenance-refused",
      substr: "positive integer",
    },
    {
      label: "invalid expectedRun commitSha",
      patch: { expectedRunPatch: { commitSha: "bad" } },
      kind: "provenance-refused",
      substr: "commitSha is invalid",
    },
    {
      label: "payload repo mismatch with run",
      patch: { expectedRunPatch: { repo: "other/repo" } },
      kind: "provenance-refused",
      substr: "mismatches expected producing audit run",
    },
    {
      label: "payload branch mismatch with run",
      patch: {
        expectedRunPatch: { baseBranch: "release", ref: "refs/heads/release" },
        envPatch: { GITHUB_REF: "refs/heads/release" },
      },
      kind: "provenance-refused",
      substr: "mismatches expected producing audit run",
    },
    {
      label: "payload audit mismatch with run",
      patch: { expectedRunPatch: { runId: "999" } },
      kind: "provenance-refused",
      substr: "mismatches expected producing audit run",
    },
    {
      label: "payload attempt mismatch with run",
      patch: { expectedRunPatch: { attempt: 2 } },
      kind: "provenance-refused",
      substr: "mismatches expected producing audit run",
    },
    {
      label: "payload commitSha mismatch with run",
      patch: { expectedRunPatch: { commitSha: "b".repeat(40) } },
      kind: "provenance-refused",
      substr: "mismatches expected producing audit run",
    },
    {
      label: "payload digest mismatch with run",
      patch: { expectedRunPatch: { artifactDigest: sha("9") }, actualArtifactDigest: sha("9") },
      kind: "provenance-refused",
      substr: "mismatches expected producing audit run",
    },
    {
      label: "unapproved runtime",
      patch: { approvedRuntimes: [] },
      kind: "provenance-refused",
      substr: "approved deno runtime set",
    },
    {
      label: "approved runtime with node engine",
      patch: {
        approvedRuntimes: makeApprovedWriterRuntimes().map((rt) => ({ ...rt, engine: "node" as const })),
      },
      kind: "provenance-refused",
      substr: "approved deno runtime set",
    },
    {
      label: "approved runtime version mismatch",
      patch: {
        approvedRuntimes: makeApprovedWriterRuntimes().map((rt) => ({ ...rt, version: "2.9.0" })),
      },
      kind: "provenance-refused",
      substr: "approved deno runtime set",
    },
    {
      label: "approved runtime channel mismatch",
      patch: {
        approvedRuntimes: makeApprovedWriterRuntimes().map((rt) => ({ ...rt, channel: "canary" })),
      },
      kind: "provenance-refused",
      substr: "approved deno runtime set",
    },
    {
      label: "approved runtime launchForm mismatch",
      patch: {
        approvedRuntimes: makeApprovedWriterRuntimes().map((rt) => ({ ...rt, launchForm: "compiled" as const })),
      },
      kind: "provenance-refused",
      substr: "approved deno runtime set",
    },
    {
      label: "approved runtime digest mismatch",
      patch: {
        approvedRuntimes: makeApprovedWriterRuntimes().map((rt) => ({ ...rt, hostExecutableDigest: sha("0") })),
      },
      kind: "provenance-refused",
      substr: "approved deno runtime set",
    },
    {
      label: "unapproved execution profile",
      patch: { approvedProfiles: [] },
      kind: "provenance-refused",
      substr: "approved self-hosted profile set",
    },
    {
      label: "approved profile id mismatch",
      patch: {
        approvedProfiles: makeApprovedWriterProfiles()
          .slice(0, 1)
          .map((p) => ({ ...p, profileId: "other-profile" })),
      },
      kind: "provenance-refused",
      substr: "approved self-hosted profile set",
    },
    {
      label: "approved profile hash mismatch",
      patch: {
        approvedProfiles: makeApprovedWriterProfiles()
          .slice(0, 1)
          .map((p) => ({ ...p, profilePolicyHash: sha("0") })),
      },
      kind: "provenance-refused",
      substr: "approved self-hosted profile set",
    },
    {
      label: "approved profile platform mismatch",
      patch: {
        approvedProfiles: makeApprovedWriterProfiles()
          .slice(0, 1)
          .map((p) => ({ ...p, platform: "linux-arm64" })),
      },
      kind: "provenance-refused",
      substr: "approved self-hosted profile set",
    },
    {
      label: "approved profile kind mismatch",
      patch: {
        approvedProfiles: makeApprovedWriterProfiles()
          .slice(0, 1)
          .map((p) => ({ ...p, environmentKind: "existing-image" as const, imageDigest: sha("c") })),
      },
      kind: "provenance-refused",
      substr: "approved self-hosted profile set",
    },
    {
      label: "missing public key",
      patch: { configPatch: { publicKey: null } },
      kind: "credential-missing",
      substr: "publicKey is not configured",
    },
    {
      label: "missing signing key",
      patch: { envPatch: { SUPERMAN_REMOTE_CACHE_SIGNING_KEY: undefined } },
      kind: "credential-missing",
      substr: "not configured",
    },
    {
      label: "missing remote url",
      patch: { configPatch: { url: null } },
      kind: "credential-missing",
      substr: "url is not configured",
    },
    {
      label: "missing write credentials",
      patch: { envPatch: { SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: undefined } },
      kind: "credential-missing",
      substr: "write credentials are missing",
    },
    {
      label: "invalid bucket prefix",
      patch: { configPatch: { bucketPrefix: "../bad" } },
      kind: "provenance-refused",
      substr: "unsafe segments",
    },
    {
      label: "invalid writer timestamp",
      patch: { now: () => new Date(Number.NaN) },
      kind: "transport-error",
      substr: "timestamp is invalid",
    },
    {
      label: "HTTP 199 on PUT",
      patch: { status: 199 },
      kind: "transport-error",
      substr: "HTTP 199",
    },
    {
      label: "HTTP 300 on PUT",
      patch: { status: 300 },
      kind: "transport-error",
      substr: "HTTP 300",
    },
    {
      label: "HTTP 500 on PUT",
      patch: { status: 500 },
      kind: "transport-error",
      substr: "HTTP 500",
    },
    {
      label: "network error on PUT",
      patch: { throwNet: true },
      kind: "transport-error",
      substr: "network failure",
    },
  ])("publishSignedSafetyLedger rejects $label", async ({ patch, kind, substr }) => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"));
    const baseEnv: Record<string, string | undefined> = {
      SUPERMAN_JOB_ROLE: "safety-ledger-writer",
      GITHUB_EVENT_NAME: "schedule",
      GITHUB_REF: "refs/heads/main",
      SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "AKIAWRITE",
      SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "SECRETWRITE",
      ...(patch.envPatch ?? {}),
    };
    const outcome = await publishSignedSafetyLedger({
      config: {
        url: "https://r2.example.test/bucket",
        bucketPrefix: "superman",
        publicKey: keys.publicKeyPem,
        ...(patch.configPatch ?? {}),
      },
      writerContext: patch.writerContext ?? makeWriterContext(),
      env: baseEnv,
      payload,
      expectedRun: makeExpectedProducerRun(payload, patch.expectedRunPatch),
      actualArtifactDigest: patch.actualArtifactDigest ?? payload.audit.artifactDigest,
      approvedProfiles: patch.approvedProfiles ?? makeApprovedWriterProfiles(),
      approvedRuntimes: patch.approvedRuntimes ?? makeApprovedWriterRuntimes(),
      operatorSeparation: patch.operatorSeparation ?? makeOperatorSeparation(),
      fetchFn: async () => {
        if (patch.throwNet) throw new Error("socket closed");
        return makeJsonResponse(patch.status ?? 200, "");
      },
      now: patch.now ?? AUDIT_NOW,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe(kind);
      expect(outcome.reason).toContain(substr);
    }
  });

  test("publishSignedSafetyLedger rejects mismatched signing key against configured publicKey", async () => {
    const keysA = makeEd25519Keys();
    const keysB = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"));
    const outcome = await publishSignedSafetyLedger({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keysB.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keysA.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome).toEqual({
      ok: false,
      kind: "credential-missing",
      reason: "safety ledger signing key does not match configured publicKey",
    });
  });

  test("publishSignedSafetyLedger rejects existing-image profile when imageDigest mismatches", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), {
      executionBinding: makeLedgerExecutionBinding({
        profileId: "linux-arm64-image",
        profilePolicyHash: sha("b"),
        platform: "linux-arm64",
        environmentKind: "existing-image",
        imageDigest: sha("c"),
        nativeInventoryHash: undefined,
      }),
    });
    const profiles = makeApprovedWriterProfiles().map((p) =>
      p.profileId === "linux-arm64-image" ? { ...p, imageDigest: sha("0") } : p,
    );
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: profiles,
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.kind).toBe("provenance-refused");
  });

  test("publishSignedSafetyLedger rejects existing-image payload matched against an existing-native profile", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), {
      executionBinding: makeLedgerExecutionBinding({
        profileId: "linux-arm64-image",
        profilePolicyHash: sha("b"),
        platform: "linux-arm64",
        environmentKind: "existing-image",
        imageDigest: sha("c"),
        nativeInventoryHash: undefined,
      }),
    });
    const profiles = [
      {
        profileId: "linux-arm64-image",
        profilePolicyHash: sha("b"),
        platform: "linux-arm64",
        environmentKind: "existing-native" as const,
        imageDigest: sha("c"),
      },
    ];
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: profiles,
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.kind).toBe("provenance-refused");
  });

  test("publishSignedSafetyLedger uses the system clock when now is omitted", async () => {
    const keys = makeEd25519Keys();
    const freshNow = new Date().toISOString();
    const basePayload = makeSafetyLedgerPayload(sha("f"));
    const payload = makeSafetyLedgerPayload(sha("f"), {
      updatedAt: freshNow,
      audit: { ...basePayload.audit, completedAt: freshNow },
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(Number.isFinite(Date.parse(outcome.envelope.signedAt))).toBe(true);
  });

  test("publishSignedSafetyLedger rejects invalid now timestamp before provenance checks", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), { policyHash: "bad" });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation({ credentialSeparationVerified: false }),
      publishRemote: false,
      now: () => new Date(Number.NaN),
    });
    expect(outcome).toEqual({
      ok: false,
      kind: "transport-error",
      reason: "safety ledger writer timestamp is invalid",
    });
  });

  test.each([
    {
      label: "future-dated updatedAt",
      patch: { updatedAt: "2026-12-16T12:02:00.000Z" },
      substr: "updatedAt is future-dated",
    },
    {
      label: "expired updatedAt",
      patch: { updatedAt: "2026-12-14T11:59:59.000Z" },
      substr: "updatedAt expired",
    },
    {
      label: "future-dated audit completedAt",
      patch: { audit: { ...makeSafetyLedgerPayload(sha("f")).audit, completedAt: "2026-12-16T12:02:00.000Z" } },
      substr: "audit.completedAt is future-dated",
    },
    {
      label: "expired audit completedAt",
      patch: { audit: { ...makeSafetyLedgerPayload(sha("f")).audit, completedAt: "2026-12-14T11:59:59.000Z" } },
      substr: "audit.completedAt expired",
    },
    {
      label: "unresolvedIncidents with state on",
      patch: { state: "on" as const, unresolvedIncidents: 1 },
      substr: "while unresolved incidents exist",
    },
    {
      label: "star wildcard quarantine with state on",
      patch: { state: "on" as const, providerQuarantines: ["*"] },
      substr: "wildcard provider quarantine",
    },
    {
      label: "all wildcard quarantine with state on",
      patch: { state: "on" as const, providerQuarantines: ["all"] },
      substr: "wildcard provider quarantine",
    },
  ])("publishSignedSafetyLedger rejects $label", async ({ patch, substr }) => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), patch);
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe("provenance-refused");
      expect(outcome.reason).toContain(substr);
    }
  });

  test("publishSignedSafetyLedger accepts audit completedAt at exact 48-hour age boundary", async () => {
    const keys = makeEd25519Keys();
    const base = makeSafetyLedgerPayload(sha("f"));
    const payload = makeSafetyLedgerPayload(sha("f"), {
      audit: { ...base.audit, completedAt: "2026-12-14T12:00:00.000Z" },
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishSignedSafetyLedger accepts updatedAt at exact 60-second clock skew boundary", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), {
      updatedAt: "2026-12-16T12:01:00.000Z",
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishSignedSafetyLedger accepts non-wildcard providerQuarantines when state is on", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), {
      state: "on",
      providers: { ts: "on", elixir: "quarantined" },
      providerQuarantines: ["elixir"],
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishSignedSafetyLedger accepts wildcard providerQuarantines when state is quarantined", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), {
      state: "quarantined",
      providerQuarantines: ["*"],
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  test("validateReceiptIdentities rejects an existing-image profile whose approved imageDigest is invalid", () => {
    const payload = makeSafetyLedgerPayload(sha("f"), {
      executionBinding: makeLedgerExecutionBinding({
        profileId: "linux-arm64-image",
        profilePolicyHash: sha("b"),
        platform: "linux-arm64",
        environmentKind: "existing-image",
        imageDigest: sha("c"),
        nativeInventoryHash: undefined,
      }),
    });
    const expectedRun = makeExpectedProducerRun(payload);
    const receiptExec = {
      profileId: "linux-arm64-image",
      profileHash: sha("b"),
      platform: "linux-arm64",
      environmentKind: "existing-image",
      runId: expectedRun.runId,
      attempt: expectedRun.attempt,
      ref: expectedRun.ref,
      eventName: expectedRun.eventName,
      repository: expectedRun.repo,
    };
    const err = validateReceiptIdentities(
      {
        producerReceipt: { runtimeIdentity: payload.runtimeIdentity },
        expectedRun,
        producerExecutionIdentity: payload.executionBinding,
        producerRuntimeIdentity: payload.runtimeIdentity,
      },
      receiptExec,
      {
        profileId: "linux-arm64-image",
        profilePolicyHash: sha("b"),
        platform: "linux-arm64",
        environmentKind: "existing-image",
        imageDigest: "not-a-digest",
      },
    );
    expect(err).toContain("imageDigest mismatches approved profile");
  });

  test("publishSignedSafetyLedger accepts unresolvedIncidents when state is quarantined", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), { state: "quarantined", unresolvedIncidents: 2 });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishSignedSafetyLedger normalizes sha256-colon approved profile digest against sha256-dash payload", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), {
      executionBinding: makeLedgerExecutionBinding({
        profileId: "linux-arm64-image",
        profilePolicyHash: sha("b"),
        platform: "linux-arm64",
        environmentKind: "existing-image",
        imageDigest: `sha256-${"c".repeat(64)}`,
        nativeInventoryHash: undefined,
      }),
    });
    const profiles = makeApprovedWriterProfiles().map((p) =>
      p.profileId === "linux-arm64-image" ? { ...p, imageDigest: `sha256:${"c".repeat(64)}` } : p,
    );
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: profiles,
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishSignedSafetyLedger verifies a real createReceipt and execution-profiles darwin-to-macos fixture", async () => {
    const keys = makeEd25519Keys();
    const rawProfiles = JSON.parse(
      readFileSync(new URL("../.superman/ci/execution-profiles.json", import.meta.url), "utf8"),
    ) as {
      profiles: {
        id: string;
        platform: string;
        environmentKind: "existing-native" | "existing-image";
        profileHash: string;
      }[];
    };
    const macProfile = rawProfiles.profiles.find((p) => p.platform === "macos-arm64");
    expect(macProfile).toBeDefined();
    if (!macProfile) return;
    const macPolicyHash = `sha256-${macProfile.profileHash}`;
    const payload = makeSafetyLedgerPayload(sha("f"), {
      executionBinding: makeLedgerExecutionBinding({
        profileId: macProfile.id,
        profilePolicyHash: macPolicyHash,
        platform: "darwin-arm64",
        environmentKind: "existing-native",
        nativeInventoryHash: sha("e"),
      }),
    });
    const receipt = createReceipt({
      kind: "gate.nightly",
      verdict: "pass",
      startedAt: "2026-12-16T09:50:00.000Z",
      durationMs: 1200,
      repo: payload.repo,
      branch: payload.baseBranch,
      baseSha: "0".repeat(40),
      headSha: payload.audit.commitSha,
      testedMergeSha: payload.audit.commitSha,
      evaluatedSha: payload.audit.commitSha,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      executionIdentity: {
        profileId: macProfile.id,
        profileHash: macProfile.profileHash,
        platform: macProfile.platform,
        environmentKind: "existing-native",
        runId: payload.audit.runId,
        attempt: payload.audit.attempt,
        ref: `refs/heads/${payload.baseBranch}`,
        eventName: "schedule",
        repository: payload.repo,
      },
      runtimeIdentity: {
        engine: payload.runtimeIdentity.engine,
        version: payload.runtimeIdentity.version,
        channel: payload.runtimeIdentity.channel,
        launchForm: payload.runtimeIdentity.launchForm,
        hostExecutableDigest: payload.runtimeIdentity.hostExecutableDigest,
      },
      results: [{ gate: "G2", status: "pass" }],
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      producerReceipt: receipt as unknown as Record<string, unknown>,
      approvedProfiles: [
        {
          profileId: macProfile.id,
          profilePolicyHash: macPolicyHash,
          profileHash: macProfile.profileHash,
          platform: macProfile.platform,
          environmentKind: macProfile.environmentKind,
        },
      ],
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishSignedSafetyLedger accepts a passing producerReceipt when publishing a quarantined ledger", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), { state: "quarantined", unresolvedIncidents: 1 });
    const receipt = createReceipt({
      kind: "gate.nightly",
      verdict: "pass",
      startedAt: "2026-12-16T09:50:00.000Z",
      durationMs: 900,
      repo: payload.repo,
      branch: payload.baseBranch,
      baseSha: "0".repeat(40),
      headSha: payload.audit.commitSha,
      testedMergeSha: payload.audit.commitSha,
      evaluatedSha: payload.audit.commitSha,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      executionIdentity: {
        profileId: payload.executionBinding.profileId,
        profileHash: payload.executionBinding.profilePolicyHash,
        platform: payload.executionBinding.platform,
        environmentKind: payload.executionBinding.environmentKind,
        runId: payload.audit.runId,
        attempt: payload.audit.attempt,
        ref: `refs/heads/${payload.baseBranch}`,
        eventName: "schedule",
        repository: payload.repo,
      },
      runtimeIdentity: {
        engine: payload.runtimeIdentity.engine,
        version: payload.runtimeIdentity.version,
        channel: payload.runtimeIdentity.channel,
        launchForm: payload.runtimeIdentity.launchForm,
        hostExecutableDigest: payload.runtimeIdentity.hostExecutableDigest,
      },
      results: [{ gate: "G2", status: "pass" }],
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      producerReceipt: receipt as unknown as Record<string, unknown>,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishSignedSafetyLedger rejects a deferred producerReceipt even when publishing a quarantined ledger", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), { state: "quarantined", unresolvedIncidents: 1 });
    const receipt = createReceipt({
      kind: "gate.nightly",
      verdict: "pass",
      startedAt: "2026-12-16T09:50:00.000Z",
      durationMs: 900,
      repo: payload.repo,
      branch: payload.baseBranch,
      baseSha: "0".repeat(40),
      headSha: payload.audit.commitSha,
      testedMergeSha: payload.audit.commitSha,
      evaluatedSha: payload.audit.commitSha,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      executionIdentity: {
        profileId: payload.executionBinding.profileId,
        profileHash: payload.executionBinding.profilePolicyHash,
        platform: payload.executionBinding.platform,
        environmentKind: payload.executionBinding.environmentKind,
        runId: payload.audit.runId,
        attempt: payload.audit.attempt,
        ref: `refs/heads/${payload.baseBranch}`,
        eventName: "schedule",
        repository: payload.repo,
      },
      runtimeIdentity: {
        engine: payload.runtimeIdentity.engine,
        version: payload.runtimeIdentity.version,
        channel: payload.runtimeIdentity.channel,
        launchForm: payload.runtimeIdentity.launchForm,
        hostExecutableDigest: payload.runtimeIdentity.hostExecutableDigest,
      },
      results: [{ gate: "G2", status: "pass" }],
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      producerReceipt: { ...(receipt as unknown as Record<string, unknown>), verdict: "deferred" },
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe("provenance-refused");
      expect(outcome.reason).toContain("failed identity or passing-verdict verification");
    }
  });

  test("publishSignedSafetyLedger permits a failing producerReceipt when publishing a quarantined ledger", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), { state: "quarantined", unresolvedIncidents: 1 });
    const receipt = createReceipt({
      kind: "gate.nightly",
      verdict: "fail",
      startedAt: "2026-12-16T09:50:00.000Z",
      durationMs: 900,
      repo: payload.repo,
      branch: payload.baseBranch,
      baseSha: "0".repeat(40),
      headSha: payload.audit.commitSha,
      testedMergeSha: payload.audit.commitSha,
      evaluatedSha: payload.audit.commitSha,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      executionIdentity: {
        profileId: payload.executionBinding.profileId,
        profileHash: payload.executionBinding.profilePolicyHash,
        platform: payload.executionBinding.platform,
        environmentKind: payload.executionBinding.environmentKind,
        runId: payload.audit.runId,
        attempt: payload.audit.attempt,
        ref: `refs/heads/${payload.baseBranch}`,
        eventName: "schedule",
        repository: payload.repo,
      },
      runtimeIdentity: {
        engine: payload.runtimeIdentity.engine,
        version: payload.runtimeIdentity.version,
        channel: payload.runtimeIdentity.channel,
        launchForm: payload.runtimeIdentity.launchForm,
        hostExecutableDigest: payload.runtimeIdentity.hostExecutableDigest,
      },
      results: [{ gate: "G2", status: "fail", kind: "failed-command" }],
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      producerReceipt: receipt as unknown as Record<string, unknown>,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  test.each([
    {
      label: "unsupported receipt schema",
      patch: { schema: "other/1" },
      substr: "failed identity or passing-verdict verification",
    },
    {
      label: "failing receipt when state is on",
      patch: { verdict: "fail" },
      substr: "failed identity or passing-verdict verification",
    },
    {
      label: "missing executionIdentity",
      patch: { executionIdentity: undefined },
      substr: "missing executionIdentity",
    },
    {
      label: "mismatched executionIdentity profileId",
      patch: {
        executionIdentity: {
          profileId: "rogue-profile",
          profileHash: sha("a"),
          platform: "linux-x64",
          environmentKind: "existing-native",
          runId: "100",
          attempt: 1,
          ref: "refs/heads/main",
          eventName: "schedule",
          repository: AUDIT_REPO,
        },
      },
      substr: "executionIdentity profileId mismatches",
    },
    {
      label: "mismatched runtimeIdentity version",
      patch: {
        runtimeIdentity: {
          engine: "deno",
          version: "2.0.0",
          channel: "stable",
          launchForm: "source",
          hostExecutableDigest: sha("1"),
        },
      },
      substr: "runtimeIdentity mismatches",
    },
  ])("publishSignedSafetyLedger rejects producerReceipt with $label", async ({ patch, substr }) => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"));
    const baseReceipt = createReceipt({
      kind: "gate.nightly",
      verdict: "pass",
      startedAt: "2026-12-16T09:50:00.000Z",
      durationMs: 900,
      repo: payload.repo,
      branch: payload.baseBranch,
      baseSha: "0".repeat(40),
      headSha: payload.audit.commitSha,
      testedMergeSha: payload.audit.commitSha,
      evaluatedSha: payload.audit.commitSha,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      executionIdentity: {
        profileId: payload.executionBinding.profileId,
        profileHash: payload.executionBinding.profilePolicyHash,
        platform: payload.executionBinding.platform,
        environmentKind: payload.executionBinding.environmentKind,
        runId: payload.audit.runId,
        attempt: payload.audit.attempt,
        ref: `refs/heads/${payload.baseBranch}`,
        eventName: "schedule",
        repository: payload.repo,
      },
      runtimeIdentity: {
        engine: payload.runtimeIdentity.engine,
        version: payload.runtimeIdentity.version,
        channel: payload.runtimeIdentity.channel,
        launchForm: payload.runtimeIdentity.launchForm,
        hostExecutableDigest: payload.runtimeIdentity.hostExecutableDigest,
      },
      results: [{ gate: "G2", status: "pass" }],
    });
    const outcome = await publishSignedSafetyLedger({
      config: { url: null, bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      producerReceipt: { ...(baseReceipt as unknown as Record<string, unknown>), ...patch },
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe("provenance-refused");
      expect(outcome.reason).toContain(substr);
    }
  });

  test("publishSignedSafetyLedger rejects invalid payload schema before signing", async () => {
    const keys = makeEd25519Keys();
    const payload = makeSafetyLedgerPayload(sha("f"), { policyHash: "bad" });
    const outcome = await publishSignedSafetyLedger({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      writerContext: makeWriterContext(),
      env: {
        SUPERMAN_JOB_ROLE: "safety-ledger-writer",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
      },
      payload,
      expectedRun: makeExpectedProducerRun(payload),
      actualArtifactDigest: payload.audit.artifactDigest,
      approvedProfiles: makeApprovedWriterProfiles(),
      approvedRuntimes: makeApprovedWriterRuntimes(),
      operatorSeparation: makeOperatorSeparation(),
      publishRemote: false,
      now: AUDIT_NOW,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.kind).toBe("provenance-refused");
  });

  test("createRemoteSafetyLedgerReader refuses an unverified remote latest pointer without fetching", async () => {
    const keys = makeEd25519Keys();
    let fetchCalls = 0;
    const reader = createRemoteSafetyLedgerReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      fetchFn: async () => {
        fetchCalls += 1;
        return makeJsonResponse(200, "{}");
      },
      now: AUDIT_NOW,
    });
    const res = await reader({
      repo: AUDIT_REPO,
      latestTrustedAudit: makeLatestTrustedAudit({ source: "remote-unverified" }),
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("unverified remote latest pointer");
    expect(fetchCalls).toBe(0);
  });

  test("createRemoteSafetyLedgerReader fetches and verifies the exact forge-verified audit run ledger", async () => {
    const keys = makeEd25519Keys();
    const policyHash = sha("f");
    const { serialized } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(policyHash),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const seenUrls: string[] = [];
    const reader = createRemoteSafetyLedgerReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      env: {
        SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID: "AKIAREAD",
        SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY: "SECRETREAD",
      },
      fetchFn: async (url: string, init: { headers: Record<string, string> }) => {
        seenUrls.push(url);
        expect(init.headers.authorization).toContain("AWS4-HMAC-SHA256");
        return makeJsonResponse(200, serialized);
      },
      now: AUDIT_NOW,
    });
    const res = await reader({
      repo: AUDIT_REPO,
      baseBranch: "main",
      policyHash,
      activeProviders: ["ts"],
      latestTrustedAudit: makeLatestTrustedAudit(),
    });
    expect(seenUrls).toEqual(["https://r2.example.test/bucket/superman/v1/acme/widgets/safety-ledger/100-1.json"]);
    expect(res.state).toBe("on");
  });

  test("createRemoteSafetyLedgerReader returns missing on HTTP 404", async () => {
    const keys = makeEd25519Keys();
    const reader = createRemoteSafetyLedgerReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      fetchFn: async () => makeJsonResponse(404, ""),
      now: AUDIT_NOW,
    });
    const res = await reader({
      repo: AUDIT_REPO,
      latestTrustedAudit: makeLatestTrustedAudit(),
    });
    expect(res.state).toBe("missing");
    expect(res.reason).toContain("not found");
  });

  test.each([
    { label: "HTTP 503 error", status: 503, body: "", substr: "HTTP 503" },
    {
      label: "oversized content-length",
      status: 200,
      body: "{}",
      contentLength: "99999999",
      substr: "maximum size limit",
    },
    {
      label: "oversized body",
      status: 200,
      body: "x".repeat(2048),
      maxResponseBytes: 512,
      substr: "maximum size limit",
    },
    {
      label: "malformed json",
      status: 200,
      body: "{broken",
      substr: "malformed JSON",
    },
    {
      label: "network failure",
      throwNet: true,
      substr: "network failure",
    },
  ])("createRemoteSafetyLedgerReader returns untrustworthy on $label", async (row) => {
    const keys = makeEd25519Keys();
    const reader = createRemoteSafetyLedgerReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      maxResponseBytes: row.maxResponseBytes,
      fetchFn: async () => {
        if (row.throwNet) throw new Error("timeout");
        return makeJsonResponse(row.status ?? 200, row.body ?? "", row.contentLength);
      },
      now: AUDIT_NOW,
    });
    const res = await reader({
      repo: AUDIT_REPO,
      latestTrustedAudit: makeLatestTrustedAudit(),
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain(row.substr);
  });

  test("createRemoteSafetyLedgerReader accepts a response matching exact maxResponseBytes content-length", async () => {
    const keys = makeEd25519Keys();
    const policyHash = sha("f");
    const { serialized } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(policyHash),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const exactBytes = Buffer.byteLength(serialized, "utf8");
    const reader = createRemoteSafetyLedgerReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      maxResponseBytes: exactBytes,
      fetchFn: async () => makeJsonResponse(200, serialized, String(exactBytes)),
      now: AUDIT_NOW,
    });
    const res = await reader({
      repo: AUDIT_REPO,
      maxAgeHours: 48,
      latestTrustedAudit: makeLatestTrustedAudit(),
    });
    expect(res.state).toBe("on");
  });

  test("createRemoteSafetyLedgerReader uses the default system clock when now is omitted", async () => {
    const keys = makeEd25519Keys();
    const freshNow = new Date().toISOString();
    const policyHash = sha("f");
    const payload = makeSafetyLedgerPayload(policyHash, {
      updatedAt: freshNow,
      audit: { ...makeSafetyLedgerPayload(policyHash).audit, completedAt: freshNow },
    });
    const { serialized } = signLedgerFixture({
      payload,
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      signedAt: freshNow,
    });
    const reader = createRemoteSafetyLedgerReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      fetchFn: async () => makeJsonResponse(200, serialized),
    });
    const res = await reader({
      repo: AUDIT_REPO,
      maxAgeHours: 48,
      latestTrustedAudit: makeLatestTrustedAudit({ completedAt: freshNow }),
    });
    expect(res.state).toBe("on");
  });

  test("createRemoteSafetyLedgerReader fails closed before network I/O on invalid clock even with publicRead", async () => {
    const keys = makeEd25519Keys();
    let fetchCalls = 0;
    const reader = createRemoteSafetyLedgerReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      fetchFn: async () => {
        fetchCalls += 1;
        return makeJsonResponse(200, "{}");
      },
      now: () => new Date(Number.NaN),
    });
    const res = await reader({
      repo: AUDIT_REPO,
      latestTrustedAudit: makeLatestTrustedAudit(),
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("invalid reader clock timestamp");
    expect(fetchCalls).toBe(0);
  });

  test("createRemoteSafetyLedgerReader returns untrustworthy without throwing when SigV4 GET signing fails", async () => {
    const keys = makeEd25519Keys();
    let fetchCalls = 0;
    let timeCalls = 0;
    const flakyDate = new Date(AUDIT_NOW_MS);
    flakyDate.getTime = () => {
      timeCalls += 1;
      return timeCalls === 1 ? AUDIT_NOW_MS : Number.NaN;
    };
    const reader = createRemoteSafetyLedgerReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      env: {
        SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID: "AKIAREAD",
        SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY: "SECRETREAD",
      },
      fetchFn: async () => {
        fetchCalls += 1;
        return makeJsonResponse(200, "{}");
      },
      now: () => flakyDate,
    });
    const res = await reader({
      repo: AUDIT_REPO,
      latestTrustedAudit: makeLatestTrustedAudit(),
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("failed signing remote safety ledger GET request");
    expect(fetchCalls).toBe(0);
  });

  test.each([
    {
      label: "maxAgeHours above 48",
      query: { repo: AUDIT_REPO, maxAgeHours: 49 },
      substr: "invalid safety ledger maxAgeHours",
    },
    {
      label: "zero maxAgeHours",
      query: { repo: AUDIT_REPO, maxAgeHours: 0 },
      substr: "invalid safety ledger maxAgeHours",
    },
    {
      label: "negative maxAgeHours",
      query: { repo: AUDIT_REPO, maxAgeHours: -1 },
      substr: "invalid safety ledger maxAgeHours",
    },
    {
      label: "NaN maxAgeHours",
      query: { repo: AUDIT_REPO, maxAgeHours: Number.NaN },
      substr: "invalid safety ledger maxAgeHours",
    },
    { label: "invalid repo path", query: { repo: "bad repo" }, substr: "repo identifier is invalid" },
    {
      label: "unconfigured private credentials",
      query: { repo: AUDIT_REPO },
      publicRead: false,
      substr: "read credentials",
    },
  ])("createRemoteSafetyLedgerReader rejects $label", async ({ query, publicRead, substr }) => {
    const keys = makeEd25519Keys();
    let fetchCalls = 0;
    const reader = createRemoteSafetyLedgerReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: publicRead ?? true,
      fetchFn: async () => {
        fetchCalls += 1;
        return makeJsonResponse(200, "{}");
      },
      now: AUDIT_NOW,
    });
    const res = await reader({ latestTrustedAudit: makeLatestTrustedAudit(), ...query });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain(substr);
    expect(fetchCalls).toBe(0);
  });
});

describe("signed safety ledger enforcement in local resolver and gate execution", () => {
  test("resolveSafetyLedger refuses an unverified signed envelope when no verifier is supplied", () => {
    const root = makeTempDir("superman-signed-no-verifier-");
    const keys = makeEd25519Keys();
    const { serialized } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f")),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const file = join(root, "ledger.json");
    writeFileSync(file, serialized, "utf8");
    const res = resolveSafetyLedger({
      root,
      repo: AUDIT_REPO,
      now: AUDIT_NOW,
      env: { SUPERMAN_SAFETY_LEDGER: file },
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("Ed25519 signature");
  });

  test("resolveRepoSafetyLedger accepts a fresh signed ledger using explicit trustedPublicKey without affected config", () => {
    const root = makeTempDir("superman-signed-explicit-key-");
    const keys = makeEd25519Keys();
    const { serialized } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f")),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const file = join(root, "ledger.json");
    writeFileSync(file, serialized, "utf8");
    const ledgerOpts = {
      root,
      repo: AUDIT_REPO,
      baseBranch: "main",
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      now: AUDIT_NOW,
      env: { SUPERMAN_SAFETY_LEDGER: file },
    };
    const res = resolveRepoSafetyLedger(ledgerOpts);
    expect(res.state).toBe("on");
  });

  test("resolveRepoSafetyLedger accepts an unsigned ledger when remote publicKey and signed requirements are absent", () => {
    const root = makeTempDir("superman-unsigned-allowed-");
    const affected = affectedTestConfig({
      providers: ["ts"],
      safetyLedgerMaxAgeHours: 48,
      cache: {
        local: true,
        actions: false,
        resetAt: null,
        remote: { url: null, bucketPrefix: "superman", publicKey: null },
      },
    }).affected;
    const file = join(root, "ledger.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: "2026-12-16T10:00:00.000Z",
        policyHash: computeAffectedPolicyHash(affected),
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const res = resolveRepoSafetyLedger({
      root,
      repo: AUDIT_REPO,
      affected,
      now: AUDIT_NOW,
      env: { SUPERMAN_SAFETY_LEDGER: file },
    });
    expect(res.state).toBe("on");
  });

  test.each([
    {
      label: "only requireSignedLedger",
      opts: { requireSignedLedger: true },
    },
    {
      label: "only latestTrustedAudit",
      opts: { latestTrustedAudit: makeLatestTrustedAudit() },
    },
    {
      label: "only expectedRuntimeBinding",
      opts: { expectedRuntimeBinding: makeLedgerRuntimeBinding() },
    },
    {
      label: "only expectedExecutionBinding",
      opts: { expectedExecutionBinding: makeLedgerExecutionBinding() },
    },
  ])("resolveRepoSafetyLedger refuses an unsigned ledger when $label is set", ({ opts }) => {
    const root = makeTempDir("superman-unsigned-blocked-");
    const file = join(root, "ledger.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: "2026-12-16T10:00:00.000Z",
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const ledgerOpts = {
      root,
      repo: AUDIT_REPO,
      ...opts,
      now: AUDIT_NOW,
      env: { SUPERMAN_SAFETY_LEDGER: file },
    };
    const res = resolveRepoSafetyLedger(ledgerOpts);
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("unsigned safety ledger");
  });

  test.each([
    {
      label: "NaN clock timestamp",
      patch: { now: () => new Date(Number.NaN) },
      substr: "invalid safety ledger clock timestamp",
    },
    { label: "zero maxAgeHours", patch: { maxAgeHours: 0 }, substr: "invalid safety ledger maxAgeHours" },
    { label: "NaN maxAgeHours", patch: { maxAgeHours: Number.NaN }, substr: "invalid safety ledger maxAgeHours" },
  ])("resolveSafetyLedger fails closed on $label", ({ patch, substr }) => {
    const root = makeTempDir("superman-invalid-clock-");
    const file = join(root, "ledger.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: "2026-12-16T10:00:00.000Z",
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const res = resolveSafetyLedger({
      root,
      repo: AUDIT_REPO,
      now: AUDIT_NOW,
      env: { SUPERMAN_SAFETY_LEDGER: file },
      ...patch,
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain(substr);
  });

  test("resolveSafetyLedger uses the default system clock when now is omitted", () => {
    const root = makeTempDir("superman-default-clock-");
    const file = join(root, "ledger.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: new Date().toISOString(),
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const res = resolveSafetyLedger({
      root,
      repo: AUDIT_REPO,
      env: { SUPERMAN_SAFETY_LEDGER: file },
    });
    expect(res.state).toBe("on");
  });

  test("resolveSafetyLedger refuses an unsigned ledger when requireSigned is enabled", () => {
    const root = makeTempDir("superman-unsigned-refused-");
    const file = join(root, "ledger.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: "2026-12-16T10:00:00.000Z",
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const ledgerOpts = {
      root,
      repo: AUDIT_REPO,
      requireSigned: true,
      now: AUDIT_NOW,
      env: { SUPERMAN_SAFETY_LEDGER: file },
    };
    const res = resolveSafetyLedger(ledgerOpts);
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toContain("unsigned safety ledger is refused");
  });

  test("forces uncached fresh execution despite a valid cached pass when the signed ledger is obsolete", async () => {
    const root = makeTempDir("superman-cache-bypass-");
    const keys = makeEd25519Keys();
    const config = makeSignedConfig(keys.publicKeyPem);
    const policyHash = computeAffectedPolicyHash(config.affected);
    const localDir = join(root, "local-cache");
    const keyInput = makeKeyInput();
    const attempt = makeAttempt({ repo: AUDIT_REPO, refKind: "local", branch: "ticket/demo-01" });

    let freshRuns = 0;
    const warm = await executeCachedGateCheck({
      gate: "G3",
      target: "repo:knip",
      stage: "pre-pr",
      keyInput,
      attempt,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      config: { local: true, actions: false, localDir, baseBranch: "main" },
      executeFresh: async () => {
        freshRuns += 1;
        return { gate: "G3", status: "pass" };
      },
      now: AUDIT_NOW,
    });
    expect(warm.hit).toBe(false);
    expect(freshRuns).toBe(1);

    const { serialized } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(policyHash),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const ledgerPath = join(root, "obsolete.json");
    writeFileSync(ledgerPath, serialized, "utf8");
    const ledgerOpts = {
      root,
      repo: AUDIT_REPO,
      baseBranch: "main",
      affected: config.affected,
      activeProviders: ["ts"],
      latestTrustedAudit: makeLatestTrustedAudit({ runId: "101", runNumber: 11, commitSha: "b".repeat(40) }),
      now: AUDIT_NOW,
      env: { SUPERMAN_SAFETY_LEDGER: ledgerPath },
    };
    const obsoleteLedger = resolveRepoSafetyLedger(ledgerOpts);
    expect(obsoleteLedger.state).toBe("untrustworthy");

    const blocked = await executeCachedGateCheck({
      gate: "G3",
      target: "repo:knip",
      stage: "pre-pr",
      keyInput,
      attempt,
      safetyLedger: obsoleteLedger,
      config: { local: true, actions: false, localDir, baseBranch: "main" },
      executeFresh: async () => {
        freshRuns += 1;
        return { gate: "G3", status: "pass" };
      },
      now: AUDIT_NOW,
    });
    expect(blocked.hit).toBe(false);
    expect(blocked.uncachedFullRequired).toBe(true);
    expect(freshRuns).toBe(2);
  });

  function setupInProcessStageRepo(cfg: ReturnType<typeof affectedTestConfig>) {
    const root = realpathSync(makeTempDir("superman-inproc-stage-"));
    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, ".superman", "ci"), { recursive: true });
    mkdirSync(join(root, ".superman-ci"), { recursive: true });
    mkdirSync(join(root, "apps", "widget"), { recursive: true });
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, "superman.config.json"), JSON.stringify(cfg), "utf8");
    writeFileSync(join(root, "apps", "widget", "index.ts"), "export const widget = 2;\n", "utf8");
    writeFileSync(join(root, "test", "widget.test.ts"), "export const ok = true;\n", "utf8");
    const bootstrapDoc = {
      version: 1,
      tools: { deno: "2.9.8", archgate: "0.61.0", tsrs: "0.20.1-ts7.1.0-beta", biome: "2.6.11", node: "26" },
      stages: { "pre-pr": ["G2"], ci: ["G2"], nightly: ["G2"] },
      policyInputs: ["superman.config.json", ".superman/ci/bootstrap.json"],
      duplication: { corpus: ["apps/**"] },
      mutation: { scope: ["apps/**"], critical: [] },
      gateDeclarations: {},
    };
    writeFileSync(join(root, ".superman", "ci", "bootstrap.json"), JSON.stringify(bootstrapDoc), "utf8");

    const trackedFiles = [
      "apps/widget/index.ts",
      "test/widget.test.ts",
      "superman.config.json",
      ".superman/ci/bootstrap.json",
    ];
    const { host, calls } = responderHost(
      [
        [
          (c) => c.program === "git" && c.args.includes("--absolute-git-dir"),
          { stdout: `${join(root, ".git")}\n${join(root, ".git")}\n${root}\n` },
        ],
        [(c) => c.program === "git" && c.args.includes("--show-toplevel"), { stdout: `${root}\n` }],
        [(c) => c.program === "git" && c.args.includes("--is-shallow-repository"), { stdout: "false\n" }],
        [(c) => c.program === "git" && c.args.includes("--git-common-dir"), { stdout: `${join(root, ".git")}\n` }],
        [(c) => c.program === "git" && c.args.includes("--git-path"), { stdout: `${join(root, ".superman-ci")}\n` }],
        [
          (c) => c.program === "git" && c.args[0] === "rev-parse" && c.args.includes("HEAD^{commit}"),
          { stdout: `${headSha}\n` },
        ],
        [
          (c) => c.program === "git" && c.args[0] === "rev-parse" && c.args.includes(`${baseSha}^{commit}`),
          { stdout: `${baseSha}\n` },
        ],
        [(c) => c.program === "git" && c.args[0] === "merge-base", { stdout: `${baseSha}\n` }],
        [(c) => c.program === "git" && c.args[0] === "symbolic-ref", { stdout: "ticket/signed-ledger\n" }],
        [(c) => c.program === "git" && c.args[0] === "status", { stdout: "" }],
        [(c) => c.program === "git" && c.args.includes("ls-files"), { stdout: "" }],
        [
          (c) => c.program === "git" && c.args[0] === "ls-tree",
          (c) => ({ stdout: c.args.includes("-z") ? `${trackedFiles.join("\0")}\0` : `${trackedFiles.join("\n")}\n` }),
        ],
        [
          (c) => c.program === "git" && c.args[0] === "diff",
          (c) => ({ stdout: c.args.includes("-z") ? "M\0apps/widget/index.ts\0" : "M\tapps/widget/index.ts\n" }),
        ],
        [
          (c) => c.program === "git" && c.args[0] === "show",
          (c) => {
            const spec = c.args[1] ?? "";
            if (spec.endsWith(":superman.ratchet.json")) return { status: 1, stderr: "not found" };
            if (spec.endsWith(":.superman/ci/bootstrap.json")) {
              return { stdout: JSON.stringify(bootstrapDoc) };
            }
            return { stdout: "export const widget = 1;\n" };
          },
        ],
        [(c) => c.program === "pnpm" && c.args.includes("tsrs"), { stdout: "" }],
        [
          (c) => c.program === "pnpm" && c.args.includes("vitest"),
          (c) => {
            const outFlag = c.args.find((a) => a.startsWith("--outputFile="));
            const outIdx = c.args.indexOf("--outputFile");
            const outPath = outFlag
              ? outFlag.slice("--outputFile=".length)
              : outIdx >= 0
                ? c.args[outIdx + 1]
                : undefined;
            if (outPath) {
              writeFileSync(
                outPath,
                JSON.stringify({
                  success: true,
                  numTotalTests: 1,
                  numPassedTests: 1,
                  numFailedTests: 0,
                  numPendingTests: 0,
                  numTodoTests: 0,
                  testResults: [{ name: join(root, "test/widget.test.ts"), status: "passed" }],
                }),
                "utf8",
              );
            }
            return { stdout: "" };
          },
        ],
        [(c) => c.program === "node", { stdout: JSON.stringify({ version: "26.15.0", nodeDenoGlobal: "undefined" }) }],
      ],
      root,
    );
    return { root, baseSha, host, calls };
  }

  test("runStageGate forces uncached full execution when signed ledger verification fails on a missing ledger", async () => {
    const keys = makeEd25519Keys();
    const cfg = makeSignedConfig(keys.publicKeyPem);
    cfg.affected = {
      ...(cfg.affected as NonNullable<typeof cfg.affected>),
      providers: ["glob"],
      globs: [
        { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
      ],
      cache: {
        local: false,
        actions: false,
        resetAt: null,
        remote: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      },
    };
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);

    const stageOpts = {
      cwd: root,
      stage: "pre-pr" as const,
      base: baseSha,
      gate: "G2",
      affected: true,
      latestTrustedAudit: makeLatestTrustedAudit(),
      receipt: ".superman-ci/signed-missing.json",
      host,
      env: cleanAffectedEnv(),
      now: AUDIT_NOW,
    };
    const outcome = await runStageGate(stageOpts);
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });

  test("runStageGate runs affected tests without --no-cache when a fresh signed ledger passes verification and recheck", async () => {
    const keys = makeEd25519Keys();
    const cfg = makeSignedConfig(keys.publicKeyPem);
    cfg.forge.repo = AUDIT_REPO;
    cfg.affected = {
      ...(cfg.affected as NonNullable<typeof cfg.affected>),
      providers: ["glob"],
      globs: [
        { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
      ],
      cache: {
        local: false,
        actions: false,
        resetAt: null,
        remote: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      },
    };
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const policyHash = computeAffectedPolicyHash(cfg.affected);
    const { serialized } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(policyHash, { providers: { glob: "on" } }),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const ledgerPath = join(root, "fresh-signed.json");
    writeFileSync(ledgerPath, serialized, "utf8");

    const stageOpts = {
      cwd: root,
      stage: "pre-pr" as const,
      base: baseSha,
      gate: "G2",
      affected: true,
      latestTrustedAudit: makeLatestTrustedAudit(),
      requireSignedLedger: true,
      receipt: ".superman-ci/signed-ok.json",
      host,
      env: { ...cleanAffectedEnv(), SUPERMAN_SAFETY_LEDGER: ledgerPath },
      now: AUDIT_NOW,
    };
    const outcome = await runStageGate(stageOpts);
    expect(outcome.code, outcome.stderr).toBe(0);
    const vitestArgs = calls.find((c) => c.args.includes("vitest"))?.args ?? [];
    expect(vitestArgs).not.toContain("--no-cache");
    expect(vitestArgs).toContain("test/widget.test.ts");
  });

  test("runStageGate downgrades to uncached full execution during provider recheck when gateCache supplies signed audit identity", async () => {
    const keys = makeEd25519Keys();
    const cfg = makeSignedConfig(keys.publicKeyPem);
    cfg.forge.repo = AUDIT_REPO;
    cfg.affected = {
      ...(cfg.affected as NonNullable<typeof cfg.affected>),
      providers: "auto",
      globs: [
        { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
      ],
      cache: {
        local: false,
        actions: false,
        resetAt: null,
        remote: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      },
    };
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const policyHash = computeAffectedPolicyHash(cfg.affected);
    const { serialized } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(policyHash, {
        providers: { glob: "quarantined" },
        providerQuarantines: ["glob"],
      }),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
    });
    const ledgerPath = join(root, "quarantined-glob.json");
    writeFileSync(ledgerPath, serialized, "utf8");

    const gateCacheOpts = {
      localCacheDir: undefined,
      latestTrustedAudit: makeLatestTrustedAudit(),
      requireSignedLedger: true,
    };
    const stageOpts = {
      cwd: root,
      stage: "pre-pr" as const,
      base: baseSha,
      gate: "G2",
      affected: true,
      gateCache: gateCacheOpts,
      receipt: ".superman-ci/signed-recheck.json",
      host,
      env: { ...cleanAffectedEnv(), SUPERMAN_SAFETY_LEDGER: ledgerPath },
      now: AUDIT_NOW,
    };
    const outcome = await runStageGate(stageOpts);
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });

  test("runStageGate forces uncached full execution when only requireSignedLedger is set without a ledger", async () => {
    const cfg = affectedTestConfig({
      providers: ["glob"],
      globs: [
        { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
      ],
      cache: {
        local: false,
        actions: false,
        resetAt: null,
        remote: { url: null, bucketPrefix: "superman", publicKey: null },
      },
    });
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const stageOpts = {
      cwd: root,
      stage: "pre-pr" as const,
      base: baseSha,
      gate: "G2",
      affected: true,
      requireSignedLedger: true,
      receipt: ".superman-ci/only-req-signed.json",
      host,
      env: cleanAffectedEnv(),
      now: AUDIT_NOW,
    };
    const outcome = await runStageGate(stageOpts);
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });

  test("runStageGate forces uncached full execution when only remote publicKey is configured without a ledger", async () => {
    const keys = makeEd25519Keys();
    const cfg = makeSignedConfig(keys.publicKeyPem);
    cfg.affected = {
      ...(cfg.affected as NonNullable<typeof cfg.affected>),
      providers: ["glob"],
      globs: [
        { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
      ],
      cache: {
        local: false,
        actions: false,
        resetAt: null,
        remote: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      },
    };
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const outcome = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/only-pubkey.json",
      host,
      env: cleanAffectedEnv(),
      now: AUDIT_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });

  test("runStageGate runs without --no-cache when affected config is absent and no signed ledger is required", async () => {
    const cfg = affectedTestConfig();
    delete cfg.affected;
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const outcome = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: false,
      receipt: ".superman-ci/no-affected.json",
      host,
      env: cleanAffectedEnv(),
      now: AUDIT_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).not.toContain("--no-cache");
  });

  test("runStageGate runs affected tests without --no-cache when cache and signed requirements are disabled", async () => {
    const cfg = affectedTestConfig({
      providers: ["glob"],
      globs: [
        { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
      ],
    });
    if (cfg.affected) delete cfg.affected.cache;
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const outcome = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/no-signed-needed.json",
      host,
      env: cleanAffectedEnv(),
      now: AUDIT_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).not.toContain("--no-cache");
  });

  test("runStageGate forces uncached full execution when requireSignedLedger rejects an unsigned ledger on disk", async () => {
    const cfg = affectedTestConfig({
      providers: ["glob"],
      globs: [
        { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
      ],
      cache: {
        local: false,
        actions: false,
        resetAt: null,
        remote: { url: null, bucketPrefix: "superman", publicKey: null },
      },
    });
    cfg.forge.repo = AUDIT_REPO;
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const ledgerPath = join(root, "unsigned-on.json");
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: "2026-12-16T10:00:00.000Z",
        policyHash: computeAffectedPolicyHash(cfg.affected),
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const stageOpts = {
      cwd: root,
      stage: "pre-pr" as const,
      base: baseSha,
      gate: "G2",
      affected: true,
      requireSignedLedger: true,
      receipt: ".superman-ci/unsigned-rejected.json",
      host,
      env: { ...cleanAffectedEnv(), SUPERMAN_SAFETY_LEDGER: ledgerPath },
      now: AUDIT_NOW,
    };
    const outcome = await runStageGate(stageOpts);
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });

  test("runStageGate enforces a quarantined unsigned ledger on disk when cache and signing are disabled", async () => {
    const cfg = affectedTestConfig({
      providers: ["glob"],
      globs: [
        { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
      ],
    });
    cfg.forge.repo = AUDIT_REPO;
    if (cfg.affected) delete cfg.affected.cache;
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const ledgerPath = join(root, "unsigned-quarantined.json");
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "quarantined",
        updatedAt: "2026-12-16T10:00:00.000Z",
        policyHash: computeAffectedPolicyHash(cfg.affected),
        selectionMissRate: 0.1,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const outcome = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/unsigned-quarantined.json",
      host,
      env: { ...cleanAffectedEnv(), SUPERMAN_SAFETY_LEDGER: ledgerPath },
      now: AUDIT_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });

  test("runStageGate rechecks a valid unsigned ledger on disk without gateCache when cache and signing are disabled", async () => {
    const cfg = affectedTestConfig({
      providers: ["glob"],
      globs: [
        { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
      ],
    });
    cfg.forge.repo = AUDIT_REPO;
    if (cfg.affected) delete cfg.affected.cache;
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const ledgerPath = join(root, "unsigned-recheck-ok.json");
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: "2026-12-16T10:00:00.000Z",
        policyHash: computeAffectedPolicyHash(cfg.affected),
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const outcome = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/unsigned-recheck-ok.json",
      host,
      env: { ...cleanAffectedEnv(), SUPERMAN_SAFETY_LEDGER: ledgerPath },
      now: AUDIT_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).not.toContain("--no-cache");
  });

  test("runStageGate passes --no-cache to Vitest when affected config is absent and safety ledger is quarantined", async () => {
    const cfg = affectedTestConfig();
    cfg.forge.repo = AUDIT_REPO;
    delete cfg.affected;
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const ledgerPath = join(root, "quarantined-full.json");
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "quarantined",
        updatedAt: "2026-12-16T10:00:00.000Z",
        selectionMissRate: 0.1,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const outcome = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: false,
      receipt: ".superman-ci/quarantined-full-no-cache.json",
      host,
      env: { ...cleanAffectedEnv(), SUPERMAN_SAFETY_LEDGER: ledgerPath },
      now: AUDIT_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });

  test("runStageGate passes --no-cache to Vitest when safety ledger is on but quarantines G2-test", async () => {
    const cfg = affectedTestConfig();
    cfg.forge.repo = AUDIT_REPO;
    delete cfg.affected;
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const ledgerPath = join(root, "on-g2test-quarantined.json");
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: "2026-12-16T10:00:00.000Z",
        selectionMissRate: 0,
        cacheQuarantines: ["G2-test"],
      }),
      "utf8",
    );
    const outcome = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: false,
      receipt: ".superman-ci/on-g2test-quarantined.json",
      host,
      env: { ...cleanAffectedEnv(), SUPERMAN_SAFETY_LEDGER: ledgerPath },
      now: AUDIT_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });

  test("runStageGate passes --no-cache to Vitest when affectedModel requires uncached full execution from a non-G2 cache quarantine", async () => {
    const cfg = affectedTestConfig({
      providers: ["glob"],
      globs: [
        { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
      ],
    });
    cfg.forge.repo = AUDIT_REPO;
    if (cfg.affected) delete cfg.affected.cache;
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const ledgerPath = join(root, "on-g5-quarantined.json");
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: "2026-12-16T10:00:00.000Z",
        policyHash: computeAffectedPolicyHash(cfg.affected),
        selectionMissRate: 0,
        cacheQuarantines: ["G5"],
      }),
      "utf8",
    );
    const outcome = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: false,
      receipt: ".superman-ci/on-g5-quarantined.json",
      host,
      env: { ...cleanAffectedEnv(), SUPERMAN_SAFETY_LEDGER: ledgerPath },
      now: AUDIT_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });

  test("runStageGate omits --no-cache when affected config is absent and safety ledger is on", async () => {
    const cfg = affectedTestConfig();
    cfg.forge.repo = AUDIT_REPO;
    delete cfg.affected;
    const { root, baseSha, host, calls } = setupInProcessStageRepo(cfg);
    const ledgerPath = join(root, "on-full.json");
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: "2026-12-16T10:00:00.000Z",
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const outcome = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: false,
      receipt: ".superman-ci/on-full-cache-ok.json",
      host,
      env: { ...cleanAffectedEnv(), SUPERMAN_SAFETY_LEDGER: ledgerPath },
      now: AUDIT_NOW,
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(calls.find((c) => c.args.includes("vitest"))?.args).not.toContain("--no-cache");
  });

  test("prepareStageGateCache forwards latestTrustedAudit and requireSignedLedger into safety verification", async () => {
    const root = makeTempDir("superman-stage-signed-");
    const keys = makeEd25519Keys();
    const config = makeSignedConfig(keys.publicKeyPem);
    const ledgerPath = join(root, "unsigned.json");
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        repo: AUDIT_REPO,
        state: "on",
        updatedAt: "2026-12-16T10:00:00.000Z",
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const { host } = responderHost(
      [[(c) => c.program === "git" && c.args.includes("--git-common-dir"), { stdout: `${join(root, ".git")}\n` }]],
      root,
    );
    const gateCacheOpts = {
      localCacheDir: join(root, "cache"),
      latestTrustedAudit: makeLatestTrustedAudit(),
      requireSignedLedger: true,
    };
    const ctx = await prepareStageGateCache({
      root,
      scanRoot: root,
      stage: "pre-pr",
      baseSha: "a".repeat(40),
      evaluatedSha: "b".repeat(40),
      branch: "ticket/demo-01",
      baseBranch: "main",
      candidateFiles: [],
      policyTools: { knip: "6.43.0" },
      policyInputs: [],
      config,
      host,
      gitTarget: { host, env: cleanAffectedEnv() },
      env: { SUPERMAN_SAFETY_LEDGER: ledgerPath },
      now: AUDIT_NOW,
      gateCache: gateCacheOpts,
    });
    expect(ctx.active).toBe(true);
    if (ctx.active) {
      expect(ctx.stageUncachedFullRequired).toBe(true);
      expect(ctx.stageUncachedFullReason).toContain("unsigned safety ledger");
    }
  });
});
