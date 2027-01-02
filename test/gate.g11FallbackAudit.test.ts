import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { SupermanConfig } from "../src/config.ts";
import { type DirectGateContext, runG11Trivy } from "../src/gates/directGates.ts";
import { isG11AbsenceOnlyNa, readG11FallbackAudit } from "../src/gates/qualityPolicy.ts";
import { evaluateQualityAccounting } from "../src/mergeReady/qualityAccounting.ts";
import type { PairedJobReceipt } from "../src/mergeReady/types.ts";
import { configTemplate } from "../src/templates/config.ts";
import { gitIn } from "./support/affectedEnv.ts";
import { type Call, type Row, responderHost } from "./support/execHost.ts";
import { createGateRepo, type GateRepo, runGate } from "./support/gateRepo.ts";

const FIXED_TIME = "2027-01-01T12:00:00.000Z";
const FIXED_NOW = () => new Date(FIXED_TIME);
const CLEAN_TRIVY_REPORT = JSON.stringify({ CreatedAt: FIXED_TIME, Results: [] });
const HIGH_SECRET_REPORT = JSON.stringify({
  CreatedAt: FIXED_TIME,
  Results: [{ Target: "src/secret.ts", Secrets: [{ Severity: "HIGH" }] }],
});
const DENO_LOCK_NPM = JSON.stringify({
  version: "5",
  specifiers: { "npm:zod@^3.24.0": "3.24.2" },
  npm: { "zod@3.24.2": { integrity: "sha512-abc" } },
});
const DENO_JSON_NPM = JSON.stringify({ imports: { zod: "npm:zod@^3.24.0" } });
const TRIVY_OK_SH = [
  "#!/bin/sh",
  'case " $* " in',
  '  *" --version "*) echo "Version: 0.77.0" ;;',
  '  *) printf \'{"CreatedAt":"%s","Results":[]}\\n\' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ;;',
  "esac",
  "exit 0",
  "",
].join("\n");
const DENO_AUDIT_OK_SH = [
  "#!/bin/sh",
  'case " $* " in',
  '  *" --version "*) echo "deno 2.9.9 (release, x86_64-unknown-linux-gnu)" ;;',
  '  *" audit "*) echo "No known vulnerabilities found" ;;',
  "esac",
  "exit 0",
  "",
].join("\n");
const ASSET = (file: string) => ({
  url: `https://github.com/denoland/deno/releases/download/v2.9.9/deno-${file}`,
  sha256: "a".repeat(64),
  binarySha256: "b".repeat(64),
  status: "accepted",
  approval: "gate1-preparation.md#64",
});
const TOOL_ASSETS = {
  deno: {
    version: "2.9.9",
    "linux-x64": ASSET("x86_64-unknown-linux-gnu.zip"),
    "darwin-arm64": ASSET("aarch64-apple-darwin.zip"),
  },
  trivy: {
    version: "0.77.0",
    "linux-x64": ASSET("trivy-linux.tar.gz"),
    "darwin-arm64": ASSET("trivy-mac.tar.gz"),
  },
};

const tempDirs: string[] = [];
const gateRepos: GateRepo[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const repo of gateRepos.splice(0)) repo.dispose();
});

function makeRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "superman-g11-178-"));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return root;
}

function makeCtx(
  scanRoot: string,
  responders: Row[],
  overrides: Partial<DirectGateContext> = {},
): { ctx: DirectGateContext; calls: Call[] } {
  const { host, calls } = responderHost(responders, scanRoot);
  return {
    calls,
    ctx: {
      root: scanRoot,
      scanRoot,
      baseSha: "0".repeat(40),
      stage: "ci",
      leg: "linux-x64",
      host,
      env: { PATH: "/usr/bin:/bin", SUPERMAN_DENO_BIN: "deno" },
      now: FIXED_NOW,
      tools: { trivy: "0.77.0", deno: "2.9.9" },
      g11Delegations: [{ stage: "ci", leg: "darwin-arm64", delegatedTo: "linux-x64", reason: "darwin delegates G11" }],
      gateDeclarations: [],
      ...overrides,
    },
  };
}

function trivyResponders(report = CLEAN_TRIVY_REPORT, status = 0): Row[] {
  return [
    [(call) => call.program === "trivy" && call.args[0] === "--version", { stdout: "Version: 0.77.0\n" }],
    [(call) => call.program === "trivy" && call.args[0] === "fs", { stdout: report, status }],
  ];
}

function denoResponders(auditOut = "No known vulnerabilities found\n", auditStatus = 0, version = "2.9.9"): Row[] {
  return [
    [(call) => call.program === "deno" && call.args[0] === "--version", { stdout: `deno ${version}\n` }],
    [(call) => call.program === "deno" && call.args[0] === "audit", { stdout: auditOut, status: auditStatus }],
  ];
}

describe("ticket 178: G11 Cargo.lock support, Deno fallback audit, and absence-only n/a", () => {
  test("accepts Cargo.lock as a Trivy-supported lockfile and runs full vuln,secret,misconfig scan", async () => {
    const root = makeRoot({ "Cargo.toml": '[package]\nname = "demo"\n', "Cargo.lock": "version = 4\n" });
    const { ctx, calls } = makeCtx(root, trivyResponders());
    const res = await runG11Trivy(ctx);
    expect(res).toMatchObject({ gate: "G11", status: "pass", toolVersion: "0.77.0" });
    const fsCall = calls.find((c) => c.program === "trivy" && c.args[0] === "fs");
    expect(fsCall?.args).toContain("vuln,secret,misconfig");
  });

  test("fails closed when Cargo.toml exists without Cargo.lock even if a G11 n/a declaration exists", async () => {
    const root = makeRoot({ "Cargo.toml": '[package]\nname = "demo"\n' });
    const { ctx, calls } = makeCtx(root, trivyResponders(), {
      gateDeclarations: [{ gate: "G11", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no pnpm" }],
    });
    const res = await runG11Trivy(ctx);
    expect(res).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: expect.stringContaining("Cargo.toml"),
    });
    expect(calls).toEqual([]);
  });

  test("delegated leg returns delegated n/a before lockfile checks when no Trivy lockfile exists", async () => {
    const root = makeRoot({ "deno.lock": DENO_LOCK_NPM, "deno.json": DENO_JSON_NPM });
    const { ctx, calls } = makeCtx(root, [], { leg: "darwin-arm64" });
    const res = await runG11Trivy(ctx);
    expect(res).toEqual({
      gate: "G11",
      status: "n/a",
      delegatedTo: "linux-x64",
      reason: "darwin delegates G11",
    });
    expect(calls).toEqual([]);
  });

  test("Deno-only repo runs mandatory Trivy secret,misconfig and pinned deno audit --level=high --lock deno.lock without ignore flags", async () => {
    const root = makeRoot({ "deno.lock": DENO_LOCK_NPM, "deno.json": DENO_JSON_NPM });
    const { ctx, calls } = makeCtx(root, [...trivyResponders(), ...denoResponders()]);
    const res = await runG11Trivy(ctx);
    expect(res).toMatchObject({
      gate: "G11",
      status: "pass",
      toolVersion: "0.77.0",
      metrics: {
        findings: 0,
        scanners: ["secret", "misconfig"],
        fallbackAudit: {
          tool: "deno",
          version: "2.9.9",
          command: ["deno", "audit", "--level=high", "--lock", "deno.lock"],
          lockfile: "deno.lock",
          auditedPackages: 1,
        },
      },
    });
    const trivyFs = calls.find((c) => c.program === "trivy" && c.args[0] === "fs");
    expect(trivyFs?.args).toContain("secret,misconfig");
    const denoAudit = calls.find((c) => c.program === "deno" && c.args[0] === "audit");
    expect(denoAudit?.args).toEqual(["audit", "--level=high", "--lock", "deno.lock"]);
  });

  test("Deno-only repo still fails on Trivy secret/misconfig HIGH findings before running deno audit", async () => {
    const root = makeRoot({ "deno.lock": DENO_LOCK_NPM, "deno.json": DENO_JSON_NPM });
    const { ctx, calls } = makeCtx(root, [...trivyResponders(HIGH_SECRET_REPORT, 1), ...denoResponders()]);
    const res = await runG11Trivy(ctx);
    expect(res.status).toBe("fail");
    expect(res.reason).toContain("HIGH/CRITICAL");
    expect(calls.some((c) => c.program === "deno")).toBe(false);
  });

  test("Deno fallback fails closed on missing, empty, symlink, malformed, stale, unsupported, zero-package, pin-mismatch, missing-tool, and empty/nonzero audit cases", async () => {
    const missingLock = makeRoot({ "deno.json": DENO_JSON_NPM });
    expect((await runG11Trivy(makeCtx(missingLock, trivyResponders()).ctx)).reason).toContain(
      "requires a regular non-empty deno.lock",
    );

    const emptyLock = makeRoot({ "deno.lock": "", "deno.json": DENO_JSON_NPM });
    expect((await runG11Trivy(makeCtx(emptyLock, trivyResponders()).ctx)).reason).toContain("regular non-empty file");

    const symlinkDir = makeRoot({ "real.lock": DENO_LOCK_NPM, "deno.json": DENO_JSON_NPM });
    symlinkSync(join(symlinkDir, "real.lock"), join(symlinkDir, "deno.lock"));
    expect((await runG11Trivy(makeCtx(symlinkDir, trivyResponders()).ctx)).reason).toContain("regular non-empty file");

    const staleManifest = makeRoot({
      "deno.lock": DENO_LOCK_NPM,
      "deno.json": JSON.stringify({ imports: { zod: "npm:zod@^3.24.0", chalk: "npm:chalk@^5.0.0" } }),
    });
    expect((await runG11Trivy(makeCtx(staleManifest, trivyResponders()).ctx)).reason).toContain("out of date");

    const importMapRepo = makeRoot({ "deno.lock": DENO_LOCK_NPM, "import_map.json": "{}" });
    expect((await runG11Trivy(makeCtx(importMapRepo, trivyResponders()).ctx)).reason).toContain("import map");

    const jsrLock = makeRoot({
      "deno.lock": JSON.stringify({
        version: "5",
        specifiers: { "npm:zod@^3.24.0": "3.24.2", "jsr:@std/path@^1.0.0": "1.0.0" },
        npm: { "zod@3.24.2": {} },
        jsr: { "@std/path@1.0.0": {} },
      }),
    });
    expect((await runG11Trivy(makeCtx(jsrLock, trivyResponders()).ctx)).reason).toContain("unsupported non-npm");

    const remoteLock = makeRoot({
      "deno.lock": JSON.stringify({
        version: "5",
        specifiers: { "npm:zod@^3.24.0": "3.24.2" },
        npm: { "zod@3.24.2": {} },
        remote: { "https://deno.land/x/foo/mod.ts": "abc" },
      }),
    });
    expect((await runG11Trivy(makeCtx(remoteLock, trivyResponders()).ctx)).reason).toContain("unsupported non-npm");

    const zeroNpm = makeRoot({ "deno.lock": JSON.stringify({ version: "5", specifiers: {}, npm: {} }) });
    expect((await runG11Trivy(makeCtx(zeroNpm, trivyResponders()).ctx)).reason).toContain("zero audited npm packages");

    const goodRoot = makeRoot({
      "deno.lock": DENO_LOCK_NPM,
      "deno.jsonc": '{\n  "imports": { "zod": "npm:zod@^3.24.0", }\n}\n',
    });
    expect(
      (await runG11Trivy(makeCtx(goodRoot, [...trivyResponders(), ...denoResponders("ok\n", 0, "2.9.8")]).ctx)).reason,
    ).toContain("pin mismatch");
    expect(
      (await runG11Trivy(makeCtx(goodRoot, [...trivyResponders(), ...denoResponders("1 high advisory\n", 1)]).ctx))
        .reason,
    ).toContain("exited 1");
    expect((await runG11Trivy(makeCtx(goodRoot, [...trivyResponders(), ...denoResponders("")]).ctx)).reason).toContain(
      "no audit evidence",
    );
    expect(
      (await runG11Trivy(makeCtx(goodRoot, [...trivyResponders(), ...denoResponders("0 packages audited\n", 0)]).ctx))
        .reason,
    ).toContain("zero audited packages");

    const missingDeno = makeCtx(goodRoot, [
      ...trivyResponders(),
      [(call) => call.program === "deno", { throwNotFound: true }],
    ]);
    expect(await runG11Trivy(missingDeno.ctx)).toMatchObject({ status: "fail", kind: "missing-tool" });
  });

  test("absence-only vulnerable-dependency n/a passes only when no manifest or lock exists and declaration matches stage and leg", async () => {
    const emptyRepo = makeRoot({ "README.md": "# docs only\n" });
    const reason = "repository has no dependency manifest or lockfile";
    const okCtx = makeCtx(emptyRepo, trivyResponders(), {
      gateDeclarations: [{ gate: "G11", stage: "ci", leg: "linux-x64", status: "n/a", reason }],
    });
    expect(await runG11Trivy(okCtx.ctx)).toMatchObject({
      gate: "G11",
      status: "n/a",
      reason,
      toolVersion: "0.77.0",
      metrics: {
        scanners: ["secret", "misconfig"],
        vulnerableDependency: { status: "n/a", reason, basis: "no-dependency-manifest-or-lock" },
      },
    });

    const wrongLeg = makeCtx(emptyRepo, trivyResponders(), {
      gateDeclarations: [{ gate: "G11", stage: "ci", leg: "darwin-arm64", status: "n/a", reason }],
    });
    expect((await runG11Trivy(wrongLeg.ctx)).status).toBe("fail");

    for (const declaration of [
      { gate: "G6", stage: "ci" as const, leg: "linux-x64", status: "n/a" as const, reason },
      { gate: "G11", stage: "pre-pr" as const, leg: "linux-x64", status: "n/a" as const, reason },
      { gate: "G11", stage: "ci" as const, leg: "linux-x64", status: "n/a" as const, reason: "   " },
      { gate: "G11", stage: "ci" as const, leg: "linux-x64", status: "unarmed" as const, reason },
    ]) {
      const invalid = makeCtx(emptyRepo, trivyResponders(), {
        gateDeclarations: [declaration],
      });
      const res = await runG11Trivy(invalid.ctx);
      expect(res).toMatchObject({ status: "fail", kind: "policy-refusal" });
      expect(res.reason).toContain("requires a declared n/a reason");
    }

    const normalizedLeg = makeCtx(emptyRepo, trivyResponders(), {
      stage: "pre-pr",
      leg: "darwin-arm64",
      gateDeclarations: [{ gate: "G11", stage: "pre-pr", leg: "macos-arm64", status: "n/a", reason }],
    });
    expect(await runG11Trivy(normalizedLeg.ctx)).toMatchObject({ gate: "G11", status: "n/a", reason });

    const secretFail = makeCtx(emptyRepo, trivyResponders(HIGH_SECRET_REPORT, 1), {
      gateDeclarations: [{ gate: "G11", stage: "ci", leg: "linux-x64", status: "n/a", reason }],
    });
    expect((await runG11Trivy(secretFail.ctx)).status).toBe("fail");
  });

  test("runG11Trivy enforces Deno pin/runtime/audit failures, custom deno paths, and Trivy full-scan failures", async () => {
    const root = makeRoot({ "deno.lock": DENO_LOCK_NPM, "deno.json": DENO_JSON_NPM });

    const pinnedCtx = makeCtx(root, trivyResponders(), { tools: { trivy: "0.77.0" } });
    expect(await runG11Trivy(pinnedCtx.ctx)).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G11: deno fallback audit requires a pinned deno version",
    });

    const versionStatus = makeCtx(root, [
      ...trivyResponders(),
      [(call) => call.program === "deno" && call.args[0] === "--version", { stdout: "deno 2.9.9\n", status: 1 }],
    ]);
    expect(await runG11Trivy(versionStatus.ctx)).toMatchObject({
      status: "fail",
      kind: "failed-command",
      reason: "G11: deno --version failed",
    });
    expect(versionStatus.calls.some((call) => call.program === "deno" && call.args[0] === "audit")).toBe(false);

    const prefixedVersion = makeCtx(root, [
      ...trivyResponders(),
      [(call) => call.program === "deno" && call.args[0] === "--version", { stdout: "prefix deno 2.9.9\n" }],
      [(call) => call.program === "deno" && call.args[0] === "audit", { stdout: "Audited 1 package.\n" }],
    ]);
    const prefixedRes = await runG11Trivy(prefixedVersion.ctx);
    expect(prefixedRes).toMatchObject({ status: "fail", kind: "policy-refusal" });
    expect(prefixedRes.reason).toContain("actual undefined");

    const spacedVersion = makeCtx(root, []);
    const spacedHost = responderHost(
      [
        ...trivyResponders(),
        [(call) => call.program === "deno" && call.args[0] === "--version", { stdout: "deno  2.9.9\n" }],
        [(call) => call.program === "deno" && call.args[0] === "audit", { stdout: "Audited 1 package.\n" }],
      ],
      root,
    );
    expect(await runG11Trivy({ ...spacedVersion.ctx, host: spacedHost.host })).toMatchObject({
      gate: "G11",
      status: "pass",
    });

    const customBin = "/custom/bin/deno";
    const customRoot = makeRoot({ "deno.lock": DENO_LOCK_NPM, "deno.json": DENO_JSON_NPM });
    const customHost = responderHost(
      [
        ...trivyResponders(),
        [(call) => call.program === customBin && call.args[0] === "--version", { stdout: "deno 2.9.9\n" }],
        [(call) => call.program === customBin && call.args[0] === "audit", { stdout: "Audited 1 package.\n" }],
        [(call) => call.program !== customBin, { status: 1 }],
      ],
      customRoot,
    );
    const customRes = await runG11Trivy(
      makeCtx(customRoot, [], {
        host: customHost.host,
        env: { PATH: "/usr/bin:/bin", SUPERMAN_DENO_BIN: customBin },
      }).ctx,
    );
    expect(customRes).toMatchObject({ gate: "G11", status: "pass" });
    expect(customHost.calls.some((call) => call.program === customBin && call.args[0] === "audit")).toBe(true);

    const hugeAudit = makeCtx(root, [...trivyResponders(), ...denoResponders("x".repeat(17 * 1024 * 1024))]);
    const hugeAuditRes = await runG11Trivy(hugeAudit.ctx);
    expect(hugeAuditRes).toMatchObject({
      status: "fail",
      kind: "failed-command",
      reason: expect.stringContaining("G11: deno audit failed:"),
    });

    const fullFailure = makeRoot({ "Cargo.toml": "[package]\n", "Cargo.lock": "version = 4\n" });
    const fullFailureRes = await runG11Trivy(makeCtx(fullFailure, trivyResponders(HIGH_SECRET_REPORT, 1)).ctx);
    expect(fullFailureRes).toMatchObject({ status: "fail", kind: "failed-command" });
    expect(fullFailureRes.reason).toContain("HIGH/CRITICAL");
  });

  test("shared fallback and absence validators reject every malformed evidence field", () => {
    const baseFallback = {
      gate: "G11",
      status: "pass",
      toolVersion: "0.77.0",
      metrics: {
        findings: 0,
        scanners: ["secret", "misconfig"],
        fallbackAudit: {
          tool: "deno",
          version: "2.9.9",
          command: ["deno", "audit", "--level=high", "--lock", "deno.lock"],
          lockfile: "deno.lock",
          auditedPackages: 1,
        },
      },
    };
    expect(readG11FallbackAudit({ gate: "G11", status: "pass", toolVersion: "0.77.0" })).toBeUndefined();
    expect(
      readG11FallbackAudit({ gate: "G11", status: "pass", metrics: { scanners: ["secret", "misconfig"] } }),
    ).toEqual({
      ok: false,
      reason: "G11 fallback audit is missing Trivy toolVersion",
    });
    expect(
      readG11FallbackAudit({
        ...baseFallback,
        metrics: { ...baseFallback.metrics, scanners: ["misconfig", "secret"] },
      }),
    ).toEqual({
      ok: false,
      reason: "G11 fallback audit must record mandatory secret and misconfig scanners",
    });
    expect(
      readG11FallbackAudit({
        ...baseFallback,
        metrics: { findings: 0, scanners: ["secret", "misconfig"] },
      }),
    ).toEqual({
      ok: false,
      reason: "G11 split-scanner pass is missing fallbackAudit evidence",
    });
    expect(
      readG11FallbackAudit({
        ...baseFallback,
        metrics: {
          fallbackAudit: baseFallback.metrics.fallbackAudit,
        },
      }),
    ).toEqual({
      ok: false,
      reason: "G11 fallback audit must record mandatory secret and misconfig scanners",
    });
    expect(
      readG11FallbackAudit({
        ...baseFallback,
        metrics: {
          ...baseFallback.metrics,
          fallbackAudit: { ...baseFallback.metrics.fallbackAudit, tool: "trivy" },
        },
      }),
    ).toEqual({
      ok: false,
      reason: "G11 fallback audit tool trivy is not deno",
    });
    expect(
      readG11FallbackAudit({
        ...baseFallback,
        metrics: {
          ...baseFallback.metrics,
          fallbackAudit: { ...baseFallback.metrics.fallbackAudit, version: "" },
        },
      }),
    ).toEqual({
      ok: false,
      reason: "G11 fallback audit is missing pinned deno version",
    });
    expect(
      readG11FallbackAudit({
        ...baseFallback,
        metrics: {
          ...baseFallback.metrics,
          fallbackAudit: { ...baseFallback.metrics.fallbackAudit, lockfile: "package-lock.json" },
        },
      }),
    ).toEqual({
      ok: false,
      reason: "G11 fallback audit must use deno.lock",
    });
    for (const command of [
      "deno audit",
      ["deno", "audit"],
      ["deno", "audit", "--level=low", "--lock", "deno.lock"],
      ["deno", "audit", "--level=high", "--lock", "deno.lock", "--extra"],
      { 0: "deno", 1: "audit", 2: "--level=high", 3: "--lock", 4: "deno.lock", length: 5 },
    ]) {
      expect(
        readG11FallbackAudit({
          ...baseFallback,
          metrics: {
            ...baseFallback.metrics,
            fallbackAudit: { ...baseFallback.metrics.fallbackAudit, command },
          },
        }),
      ).toEqual({
        ok: false,
        reason: "G11 fallback audit command must be deno audit --level=high --lock deno.lock",
      });
    }
    for (const auditedPackages of ["1", 1.5, 0, -1]) {
      expect(
        readG11FallbackAudit({
          ...baseFallback,
          metrics: {
            ...baseFallback.metrics,
            fallbackAudit: { ...baseFallback.metrics.fallbackAudit, auditedPackages },
          },
        }),
      ).toEqual({
        ok: false,
        reason: "G11 fallback audit must record a positive auditedPackages count",
      });
    }

    const baseAbsence = {
      gate: "G11",
      status: "n/a",
      reason: "no manifest or lock",
      toolVersion: "0.77.0",
      metrics: {
        findings: 0,
        scanners: ["secret", "misconfig"],
        vulnerableDependency: {
          status: "n/a",
          reason: "no manifest or lock",
          basis: "no-dependency-manifest-or-lock",
        },
      },
    };
    expect(isG11AbsenceOnlyNa(baseAbsence)).toBe(true);
    for (const invalid of [
      { ...baseAbsence, gate: "G6" },
      { ...baseAbsence, status: "pass" },
      { ...baseAbsence, delegatedTo: "linux-x64" },
      { ...baseAbsence, reason: " " },
      { ...baseAbsence, toolVersion: "" },
      { ...baseAbsence, metrics: undefined },
      { ...baseAbsence, metrics: { ...baseAbsence.metrics, scanners: ["secret"] } },
      { ...baseAbsence, metrics: { ...baseAbsence.metrics, scanners: ["secret", "misconfig", "vuln"] } },
      { ...baseAbsence, metrics: { ...baseAbsence.metrics, scanners: ["secret", "other"] } },
      { ...baseAbsence, metrics: { ...baseAbsence.metrics, scanners: ["other", "misconfig"] } },
      { ...baseAbsence, metrics: { ...baseAbsence.metrics, scanners: "secret,misconfig" } },
      { ...baseAbsence, metrics: { scanners: ["secret", "misconfig"], vulnerableDependency: undefined } },
      {
        ...baseAbsence,
        metrics: {
          ...baseAbsence.metrics,
          vulnerableDependency: { ...baseAbsence.metrics.vulnerableDependency, status: "pass" },
        },
      },
      {
        ...baseAbsence,
        metrics: {
          ...baseAbsence.metrics,
          vulnerableDependency: { ...baseAbsence.metrics.vulnerableDependency, reason: "different" },
        },
      },
      {
        ...baseAbsence,
        metrics: {
          ...baseAbsence.metrics,
          vulnerableDependency: { ...baseAbsence.metrics.vulnerableDependency, basis: "other" },
        },
      },
    ]) {
      expect(isG11AbsenceOnlyNa(invalid)).toBe(false);
    }
  });

  test("Deno-only CLI fixture runs gate pre-pr and ci --gate G11 with fallback audit evidence in receipt", async () => {
    const config = JSON.parse(
      configTemplate({
        repoKind: "polyglot",
        appId: 123456,
        appSlug: "acme-agent",
        approver: "octo-approver",
        repo: "acme/widgets",
        requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
      }),
    ) as SupermanConfig;
    config.gates.typecheck = ["deno", "check", "src/**/*.ts"];
    config.gates.lint = ["deno", "lint", "src"];
    config.gates.test = ["deno", "test", "tests"];
    config.gates.testRelated = ["deno", "test", "tests"];
    config.gates.knip = { enabled: false };
    config.gates.jscpd = { enabled: false };
    const repo = createGateRepo(
      config,
      {
        "deno.json": DENO_JSON_NPM,
        "deno.lock": DENO_LOCK_NPM,
        "src/feature.ts": "export const x = 1;\n",
        ".superman/ci/bootstrap.json": JSON.stringify({
          tools: { trivy: "0.77.0", deno: "2.9.9" },
          declarations: {},
        }),
        ".superman/ci/mutation-delegations.json": "{}\n",
        ".superman/ci/tool-assets.json": `${JSON.stringify(TOOL_ASSETS)}\n`,
      },
      { trivy: TRIVY_OK_SH, deno: DENO_AUDIT_OK_SH },
    );
    gateRepos.push(repo);
    const prePr = await runGate(repo, ["pre-pr", "--gate", "G11"], {
      SUPERMAN_LEG: "linux-x64",
      SUPERMAN_DENO_BIN: "deno",
    });
    expect(prePr.code, prePr.stderr).toBe(0);
    expect(prePr.receipt.results).toEqual([
      expect.objectContaining({
        gate: "G11",
        status: "pass",
        metrics: expect.objectContaining({
          scanners: ["secret", "misconfig"],
          fallbackAudit: expect.objectContaining({ tool: "deno", version: "2.9.9", auditedPackages: 1 }),
        }),
      }),
    ]);

    gitIn(repo.cwd, "checkout", "-q", "main");
    const ci = await runGate(repo, ["ci", "--gate", "G11"], {
      SUPERMAN_LEG: "linux-x64",
      SUPERMAN_DENO_BIN: "deno",
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_NAME: "main",
      GITHUB_HEAD_REF: "",
      GITHUB_SHA: gitIn(repo.cwd, "rev-parse", "HEAD"),
    });
    expect(ci.code, ci.stderr).toBe(0);
    expect(ci.receipt.results[0]).toMatchObject({
      gate: "G11",
      status: "pass",
      metrics: { fallbackAudit: { tool: "deno", version: "2.9.9", auditedPackages: 1 } },
    });
  });

  function mergeReadyFixture() {
    const fullGates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
    const baseStages = {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G10"] },
      "pre-pr": { feedback: "full", scope: "full", gates: fullGates },
      ci: { feedback: "full", scope: "full", gates: fullGates },
      nightly: { feedback: "full", scope: "full", gates: fullGates },
    };
    const baseReceipt = (g11Result: Record<string, unknown>, leg: "linux-x64" | "macos-arm64"): PairedJobReceipt => ({
      workflow: ".github/workflows/ci.yml",
      check: { workflow: ".github/workflows/ci.yml", job: `bootstrap (${leg})`, app: "github-actions" },
      run: {
        id: 100,
        path: ".github/workflows/ci.yml",
        head_branch: "ticket/superman-v0-178",
        run_number: 1,
        run_attempt: 1,
      },
      artifact: `bootstrap-${leg}`,
      job: {
        id: leg === "linux-x64" ? 1 : 2,
        name: `bootstrap (${leg})`,
        conclusion: "success",
        started_at: "2027-01-01T00:00:00Z",
        completed_at: "2027-01-01T00:01:00Z",
        runner_name: `self-hosted-${leg}`,
        labels: ["self-hosted", leg],
      },
      receipt: {
        stage: "ci",
        feedback: "full",
        scope: "full",
        satisfiesFullBar: true,
        verdict: "pass",
        leg,
        tools: { deno: "2.9.9", trivy: "0.77.0" },
        results: [
          { gate: "G1", status: "pass" },
          { gate: "G2", status: "pass" },
          { gate: "G3", status: "pass" },
          { gate: "G4", status: "pass" },
          { gate: "G5", status: "pass" },
          { gate: "G6", status: "n/a", reason: "no product changes" },
          { gate: "G7", status: "pass" },
          { gate: "G8", status: "pass" },
          { gate: "G9", status: "n/a", reason: "knowledge" },
          { gate: "G10", status: "pass" },
          g11Result,
        ],
      },
    });
    const legPlatforms = new Map<string, "linux-x64" | "macos-arm64">([
      ["bootstrap (linux-x64)", "linux-x64"],
      ["bootstrap (macos-arm64)", "macos-arm64"],
    ]);
    const makeBootstrap = (extraDecls: Record<string, unknown>[] = []) => ({
      tools: { deno: "2.9.9", trivy: "0.77.0" },
      stages: baseStages,
      declarations: [
        { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no product changes" },
        { gate: "G9", stage: "ci", leg: "linux-x64", status: "n/a", reason: "knowledge" },
        { gate: "G6", stage: "ci", leg: "macos-arm64", status: "n/a", reason: "no product changes" },
        { gate: "G9", stage: "ci", leg: "macos-arm64", status: "n/a", reason: "knowledge" },
        ...extraDecls,
      ],
      delegations: {
        G11: { ci: { "macos-arm64": { delegatedTo: "linux-x64", reason: "delegated" } } },
      },
    });
    const fallbackEntry = {
      gate: "G11",
      status: "pass",
      toolVersion: "0.77.0",
      metrics: {
        findings: 0,
        scanners: ["secret", "misconfig"],
        fallbackAudit: {
          tool: "deno",
          version: "2.9.9",
          command: ["deno", "audit", "--level=high", "--lock", "deno.lock"],
          lockfile: "deno.lock",
          auditedPackages: 1,
        },
      },
    };
    const absenceReason = "no manifest or lock";
    const absenceEntry = {
      gate: "G11",
      status: "n/a",
      reason: absenceReason,
      toolVersion: "0.77.0",
      metrics: {
        findings: 0,
        scanners: ["secret", "misconfig"],
        vulnerableDependency: {
          status: "n/a",
          reason: absenceReason,
          basis: "no-dependency-manifest-or-lock",
        },
      },
    };
    return { baseReceipt, legPlatforms, makeBootstrap, fallbackEntry, absenceReason, absenceEntry };
  }

  test("merge-ready quality accounting validates fallback audit evidence", () => {
    const { baseReceipt, legPlatforms, makeBootstrap, fallbackEntry } = mergeReadyFixture();
    expect(readG11FallbackAudit(fallbackEntry)).toEqual({
      ok: true,
      evidence: { tool: "deno", version: "2.9.9", auditedPackages: 1 },
    });
    expect(
      readG11FallbackAudit({ gate: "G11", status: "pass", toolVersion: "0.77.0", metrics: { findings: 0 } }),
    ).toBeUndefined();
    expect(
      readG11FallbackAudit({ gate: "G11", status: "pass", metrics: { scanners: ["secret", "misconfig"] } }),
    ).toMatchObject({ ok: false });

    const okFallback = evaluateQualityAccounting({
      bootstrap: makeBootstrap(),
      coveragePolicy: { status: "absent" },
      legPlatforms,
      paired: [
        baseReceipt(fallbackEntry, "linux-x64"),
        baseReceipt({ gate: "G11", status: "n/a", delegatedTo: "linux-x64", reason: "delegated" }, "macos-arm64"),
      ],
    });
    expect(okFallback).toEqual([]);

    const wrongVersion = evaluateQualityAccounting({
      bootstrap: makeBootstrap(),
      coveragePolicy: { status: "absent" },
      legPlatforms,
      paired: [
        baseReceipt(
          {
            ...fallbackEntry,
            metrics: {
              ...fallbackEntry.metrics,
              fallbackAudit: { ...fallbackEntry.metrics.fallbackAudit, version: "2.9.8" },
            },
          },
          "linux-x64",
        ),
      ],
    });
    expect(wrongVersion.some((r) => r.includes("fallback audit"))).toBe(true);
  });

  test("shared absence-only predicate recognizes declared absence-only G11 n/a entries", () => {
    const { baseReceipt, legPlatforms, makeBootstrap, absenceReason, absenceEntry } = mergeReadyFixture();
    expect(isG11AbsenceOnlyNa(absenceEntry)).toBe(true);
    expect(isG11AbsenceOnlyNa({ ...absenceEntry, delegatedTo: "linux-x64" })).toBe(false);
    const okAbsence = evaluateQualityAccounting({
      bootstrap: makeBootstrap([{ gate: "G11", stage: "ci", leg: "linux-x64", status: "n/a", reason: absenceReason }]),
      coveragePolicy: { status: "absent" },
      legPlatforms,
      paired: [
        baseReceipt(absenceEntry, "linux-x64"),
        baseReceipt({ gate: "G11", status: "n/a", delegatedTo: "linux-x64", reason: "delegated" }, "macos-arm64"),
      ],
    });
    expect(okAbsence).toEqual([]);
  });

  test("merge-ready quality accounting fails closed on invalid absence evidence, declarations, and fallback pins", () => {
    const { baseReceipt, legPlatforms, makeBootstrap, fallbackEntry, absenceReason, absenceEntry } =
      mergeReadyFixture();
    const delegatedMac = baseReceipt(
      { gate: "G11", status: "n/a", delegatedTo: "linux-x64", reason: "delegated" },
      "macos-arm64",
    );
    const accounting = (
      paired: PairedJobReceipt[],
      bootstrap: Parameters<typeof evaluateQualityAccounting>[0]["bootstrap"],
      toolAssets?: Record<string, unknown>,
    ) => {
      const baseInput: Parameters<typeof evaluateQualityAccounting>[0] = {
        bootstrap,
        coveragePolicy: { status: "absent" },
        legPlatforms,
        paired,
      };
      return evaluateQualityAccounting(toolAssets === undefined ? baseInput : Object.assign(baseInput, { toolAssets }));
    };
    const absenceDeclaration = { gate: "G11", stage: "ci", leg: "linux-x64", status: "n/a", reason: absenceReason };

    const malformedAbsence = {
      ...absenceEntry,
      metrics: { ...absenceEntry.metrics, vulnerableDependency: undefined },
    };
    expect(
      accounting([baseReceipt(malformedAbsence, "linux-x64"), delegatedMac], makeBootstrap([absenceDeclaration])).some(
        (r) => r.includes("cannot mark G11 n/a on linux-x64"),
      ),
    ).toBe(true);

    expect(
      accounting([baseReceipt(absenceEntry, "linux-x64"), delegatedMac], makeBootstrap()).some((r) =>
        r.includes("G11: undeclared n/a for ci/linux-x64"),
      ),
    ).toBe(true);

    expect(
      accounting(
        [baseReceipt(absenceEntry, "linux-x64"), delegatedMac],
        makeBootstrap([{ ...absenceDeclaration, reason: "different declared reason" }]),
      ).some((r) => r.includes("G11 absence-only n/a reason disagrees with its declaration")),
    ).toBe(true);

    const malformedFallback = { ...fallbackEntry, toolVersion: "" };
    expect(
      accounting([baseReceipt(malformedFallback, "linux-x64"), delegatedMac], makeBootstrap()).some((r) =>
        r.includes("G11 fallback audit is missing Trivy toolVersion"),
      ),
    ).toBe(true);

    const noDenoPinBootstrap = { ...makeBootstrap(), tools: { trivy: "0.77.0" } };
    expect(accounting([baseReceipt(fallbackEntry, "linux-x64"), delegatedMac], noDenoPinBootstrap)).toEqual([]);
    expect(
      accounting([baseReceipt(fallbackEntry, "linux-x64"), delegatedMac], noDenoPinBootstrap, {
        deno: { version: "2.9.8" },
      }).some((r) => r.includes("G11 fallback audit deno 2.9.9 disagrees with pinned 2.9.8")),
    ).toBe(true);
    expect(
      accounting(
        [baseReceipt({ ...fallbackEntry, toolVersion: "0.76.1" }, "linux-x64"), delegatedMac],
        noDenoPinBootstrap,
      ).some((r) => r.includes("G11 toolVersion 0.76.1 disagrees with pinned trivy 0.77.0")),
    ).toBe(true);
    expect(
      accounting(
        [baseReceipt({ ...absenceEntry, toolVersion: "0.76.1" }, "linux-x64"), delegatedMac],
        makeBootstrap([absenceDeclaration]),
      ).some((r) => r.includes("G11 toolVersion 0.76.1 disagrees with pinned trivy 0.77.0")),
    ).toBe(true);

    const noToolsBootstrap = { ...makeBootstrap() };
    delete (noToolsBootstrap as { tools?: unknown }).tools;
    expect(accounting([baseReceipt(fallbackEntry, "linux-x64"), delegatedMac], noToolsBootstrap)).toEqual([]);
    expect(accounting([baseReceipt(fallbackEntry, "linux-x64"), delegatedMac], noToolsBootstrap, {})).toEqual([]);
    expect(
      accounting(
        [baseReceipt({ ...fallbackEntry, toolVersion: "0.76.1" }, "linux-x64"), delegatedMac],
        noToolsBootstrap,
        { trivy: { version: "0.77.0" }, deno: { version: "2.9.9" } },
      ).some((r) => r.includes("G11 toolVersion 0.76.1 disagrees with pinned trivy 0.77.0")),
    ).toBe(true);

    const plainPass = { gate: "G11", status: "pass", toolVersion: "0.77.0" };
    expect(accounting([baseReceipt(plainPass, "linux-x64"), delegatedMac], makeBootstrap())).toEqual([]);
  });

  test("fails closed when a supported lockfile masks an unbacked manifest or a recognized lock has no audit", async () => {
    const masked = makeCtx(makeRoot({ "package-lock.json": "{}", "Cargo.toml": "[package]\n" }), trivyResponders());
    const maskedRes = await runG11Trivy(masked.ctx);
    expect(maskedRes).toMatchObject({ status: "fail", kind: "policy-refusal" });
    expect(maskedRes.reason).toContain("Cargo.toml");
    expect(masked.calls).toEqual([]);

    const unsupportedLock = makeCtx(makeRoot({ "Podfile.lock": "x\n" }), trivyResponders(), {
      gateDeclarations: [{ gate: "G11", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no deps" }],
    });
    const unsupportedRes = await runG11Trivy(unsupportedLock.ctx);
    expect(unsupportedRes).toMatchObject({ status: "fail", kind: "policy-refusal" });
    expect(unsupportedRes.reason).toContain("Podfile.lock");
    expect(unsupportedLock.calls).toEqual([]);

    const podfile = makeCtx(makeRoot({ Podfile: "source 'https://example.test/pods'\n" }), trivyResponders());
    const podfileRes = await runG11Trivy(podfile.ctx);
    expect(podfileRes).toMatchObject({ status: "fail", kind: "policy-refusal" });
    expect(podfileRes.reason).toContain("Podfile");
    expect(podfile.calls).toEqual([]);

    const mixedUnsupported = makeCtx(makeRoot({ "package-lock.json": "{}", "Podfile.lock": "x\n" }), trivyResponders());
    const mixedUnsupportedRes = await runG11Trivy(mixedUnsupported.ctx);
    expect(mixedUnsupportedRes).toMatchObject({ status: "fail", kind: "policy-refusal" });
    expect(mixedUnsupportedRes.reason).toContain("Podfile.lock");
    expect(mixedUnsupported.calls).toEqual([]);

    const unrecognizedRepo = makeCtx(makeRoot({ "environment.yml": "name: env\n" }), trivyResponders(), {
      gateDeclarations: [{ gate: "G11", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no deps" }],
    });
    const unrecognizedRes = await runG11Trivy(unrecognizedRepo.ctx);
    expect(unrecognizedRes).toMatchObject({ status: "fail", kind: "policy-refusal" });
    expect(unrecognizedRes.reason).toContain("environment.yml");
    expect(unrecognizedRepo.calls).toEqual([]);

    const unknownFileRepo = makeCtx(makeRoot({ "mystery.toml": "[deps]\n" }), trivyResponders(), {
      gateDeclarations: [{ gate: "G11", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no deps" }],
    });
    const unknownFileRes = await runG11Trivy(unknownFileRepo.ctx);
    expect(unknownFileRes).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G11: unrecognized file mystery.toml prevents absence-only vulnerable-dependency n/a",
    });
    expect(unknownFileRepo.calls).toEqual([]);
  });

  test("mixed Trivy and Deno evidence runs full Trivy scan plus Deno preflight and deno audit, or fails closed", async () => {
    const mixedOk = makeRoot({
      "package.json": "{}",
      "package-lock.json": "{}",
      "deno.json": DENO_JSON_NPM,
      "deno.lock": DENO_LOCK_NPM,
    });
    const { ctx, calls } = makeCtx(mixedOk, [...trivyResponders(), ...denoResponders()]);
    const okRes = await runG11Trivy(ctx);
    expect(okRes).toMatchObject({
      gate: "G11",
      status: "pass",
      toolVersion: "0.77.0",
      metrics: {
        findings: 0,
        scanners: ["vuln", "secret", "misconfig"],
        fallbackAudit: {
          tool: "deno",
          version: "2.9.9",
          command: ["deno", "audit", "--level=high", "--lock", "deno.lock"],
          lockfile: "deno.lock",
          auditedPackages: 1,
        },
      },
    });
    expect(calls.find((c) => c.program === "trivy" && c.args[0] === "fs")?.args).toContain("vuln,secret,misconfig");
    expect(calls.find((c) => c.program === "deno" && c.args[0] === "audit")?.args).toEqual([
      "audit",
      "--level=high",
      "--lock",
      "deno.lock",
    ]);
    expect(readG11FallbackAudit(okRes as Record<string, unknown>)).toEqual({
      ok: true,
      evidence: { tool: "deno", version: "2.9.9", auditedPackages: 1 },
    });

    const mixedMissingDenoLock = makeRoot({
      "package.json": "{}",
      "package-lock.json": "{}",
      "deno.json": DENO_JSON_NPM,
    });
    const missingDenoLockRes = await runG11Trivy(makeCtx(mixedMissingDenoLock, trivyResponders()).ctx);
    expect(missingDenoLockRes).toMatchObject({ status: "fail", kind: "policy-refusal" });
    expect(missingDenoLockRes.reason).toContain("deno.lock");

    const mixedJsr = makeRoot({
      "package.json": "{}",
      "package-lock.json": "{}",
      "deno.lock": JSON.stringify({
        version: "5",
        specifiers: { "npm:zod@^3.24.0": "3.24.2" },
        npm: { "zod@3.24.2": {} },
        jsr: { "@std/path@1.0.0": {} },
      }),
    });
    const mixedJsrRes = await runG11Trivy(makeCtx(mixedJsr, trivyResponders()).ctx);
    expect(mixedJsrRes).toMatchObject({ status: "fail", kind: "policy-refusal" });
    expect(mixedJsrRes.reason).toContain("unsupported non-npm");

    for (const badScanners of [
      ["secret", "vuln", "misconfig"],
      ["vuln", "secret", "misconfig", "extra"],
      ["other", "secret", "misconfig"],
      ["vuln", "other", "misconfig"],
      ["vuln", "secret", "other"],
      "vuln,secret,misconfig",
    ]) {
      expect(
        readG11FallbackAudit({
          ...(okRes as Record<string, unknown>),
          metrics: {
            ...(okRes as { metrics: Record<string, unknown> }).metrics,
            scanners: badScanners,
          },
        }),
      ).toEqual({
        ok: false,
        reason: "G11 fallback audit must record mandatory secret and misconfig scanners",
      });
    }
  });

  test("resolves Deno fallback pin from superman.lock.json, rejects conflicting pins, and forwards proxy/update-check env", async () => {
    const lockOnlyRoot = makeRoot({
      "deno.lock": DENO_LOCK_NPM,
      "deno.json": DENO_JSON_NPM,
      "superman.lock.json": JSON.stringify({ version: 1, tools: { deno: "2.9.9" } }),
    });
    const { ctx: lockCtx, calls: lockCalls } = makeCtx(lockOnlyRoot, [...trivyResponders(), ...denoResponders()], {
      tools: { trivy: "0.77.0" },
      env: { PATH: "/usr/bin:/bin", SUPERMAN_DENO_BIN: "deno", HTTPS_PROXY: "https://proxy.example.test:8443" },
    });
    const lockRes = await runG11Trivy(lockCtx);
    expect(lockRes).toMatchObject({
      gate: "G11",
      status: "pass",
      toolVersion: "0.77.0",
      metrics: { fallbackAudit: { tool: "deno", version: "2.9.9", auditedPackages: 1 } },
    });
    const verCall = lockCalls.find((c) => c.program === "deno" && c.args[0] === "--version");
    const auditCall = lockCalls.find((c) => c.program === "deno" && c.args[0] === "audit");
    expect(verCall?.env?.DENO_NO_UPDATE_CHECK).toBe("1");
    expect(verCall?.env?.NO_COLOR).toBe("1");
    expect(auditCall?.env?.DENO_NO_UPDATE_CHECK).toBe("1");
    expect(auditCall?.env?.NO_COLOR).toBe("1");
    expect(auditCall?.env?.HTTPS_PROXY).toBe("https://proxy.example.test:8443");

    const conflictRoot = makeRoot({
      "deno.lock": DENO_LOCK_NPM,
      "deno.json": DENO_JSON_NPM,
      "superman.lock.json": JSON.stringify({ version: 1, tools: { deno: "2.9.9" } }),
      ".superman/ci/tool-assets.json": JSON.stringify({ deno: { version: "2.9.8" } }),
    });
    const conflictRes = await runG11Trivy(makeCtx(conflictRoot, trivyResponders(), { tools: { trivy: "0.77.0" } }).ctx);
    expect(conflictRes).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G11: conflicting deno pins across bootstrap, tool-assets.json, and superman.lock.json",
    });

    for (const marker of ["superman.config.json.tmp", "superman.lock.json.tmp", "superman.config.json.bak"] as const) {
      const trivyPendingRoot = makeRoot({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", [marker]: "{}\n" });
      const trivyPending = makeCtx(trivyPendingRoot, trivyResponders());
      const trivyPendingRes = await runG11Trivy(trivyPending.ctx);
      expect(trivyPendingRes).toMatchObject({
        gate: "G11",
        status: "fail",
        kind: "policy-refusal",
        reason: expect.stringContaining(`G11: ${marker} is pending from an interrupted init`),
      });
      expect(trivyPending.calls).toEqual([]);

      const absencePendingRoot = makeRoot({});
      symlinkSync("missing-target", join(absencePendingRoot, marker));
      const absencePending = makeCtx(absencePendingRoot, trivyResponders(), {
        gateDeclarations: [{ gate: "G11", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no deps" }],
      });
      const absencePendingRes = await runG11Trivy(absencePending.ctx);
      expect(absencePendingRes).toMatchObject({
        gate: "G11",
        status: "fail",
        kind: "policy-refusal",
        reason: expect.stringContaining(`G11: ${marker} is pending from an interrupted init`),
      });
      expect(absencePending.calls).toEqual([]);

      const delegatedPending = makeCtx(trivyPendingRoot, [], { leg: "darwin-arm64" });
      const delegatedPendingRes = await runG11Trivy(delegatedPending.ctx);
      expect(delegatedPendingRes).toMatchObject({
        gate: "G11",
        status: "fail",
        kind: "policy-refusal",
        reason: expect.stringContaining(`G11: ${marker} is pending from an interrupted init`),
      });
    }
  });
});
