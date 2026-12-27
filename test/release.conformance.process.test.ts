import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { assembleSourceBundle, embeddedSchemaDigests, extractVerifiedTarGz } from "../src/release/assemble.ts";
import { runPublicCliConformance } from "../src/release/conformance.ts";
import { loadReleasePolicy } from "../src/release/manifest.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import { nodeHost } from "./support/execHost.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test("TDD slice (a): public CLI conformance passes against an extracted source release from an unrelated cwd under real Deno 2.9.8", async () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const assembled = assembleSourceBundle({
    policy,
    version: RELEASE_VERSION,
    sourceRoot: REPO_ROOT,
    overlaySkills: ["ship", "adr-rule"],
  });
  const extractedDir = makeTempDir("superman-extracted-source-");
  const verified = extractVerifiedTarGz(assembled.tarGz, extractedDir, {
    policy,
    kind: "source",
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: assembled.overlayHashes,
    expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
  });
  expect(verified.ok).toBe(true);
  expect(existsSync(join(extractedDir, "src", "main.ts"))).toBe(true);

  const denoBin = process.env.SUPERMAN_DENO_BIN || "deno";
  const hostPlatform = `${process.platform}-${process.arch}` as "darwin-arm64" | "linux-x64" | "linux-arm64";
  const report = await runPublicCliConformance({
    policy,
    route: {
      kind: "source",
      extractedRoot: extractedDir,
      denoBin,
      expectedDenoVersion: policy.manifest.toolchain.deno.version,
      platform: hostPlatform,
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    },
    overlaySkills: ["ship", "adr-rule"],
    expectedOverlayHashes: assembled.overlayHashes,
    host: nodeHost(),
    callerEnv: {
      PATH: process.env.PATH,
      HOME: makeTempDir("superman-home-"),
      TMPDIR: makeTempDir("superman-tmp-"),
      DENO_V8_FLAGS: "--not-a-valid-v8-flag-must-be-neutralized",
      DENO_PERMISSION_BROKER_PATH: "/nonexistent/broker",
      NODE_OPTIONS: "--not-a-valid-node-option",
      DENORT_BIN: "/nonexistent/denort",
    },
  });

  if (report.toolFailure) {
    throw new Error(`tool error: ${report.failures.join("; ")}`);
  }
  expect(report.failures).toEqual([]);
  expect(report.ok).toBe(true);
  expect(report.routeKind).toBe("source");
  expect(report.embeddedSchemaDigests).toEqual(embeddedSchemaDigests());
  expect(report.onDiskOverlayHashes).toEqual(assembled.overlayHashes);
  expect(report.checks.every((check: { status: string }) => check.status === "pass")).toBe(true);
  expect(report.checks.some((check: { id: string }) => check.id === "noninteractive-permission-denial")).toBe(true);
  expect(report.checks.some((check: { id: string }) => check.id === "linked-worktree-behavior")).toBe(true);
  expect(report.checks.some((check: { id: string }) => check.id === "all-three-harnesses-cli-sync")).toBe(true);
  expect(report.checks.some((check: { id: string }) => check.id === "timeout-signal-cleanup")).toBe(true);
  expect(report.checks.find((check: { id: string }) => check.id === "timeout-signal-cleanup")?.detail).toContain(
    "descendant=cleaned",
  );
  expect(report.checks.find((check: { id: string }) => check.id === "stop-signal-cleanup")).toEqual({
    id: "stop-signal-cleanup",
    status: "pass",
    detail: "error=undefined status=143 descendant=cleaned",
  });
});
