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
  '  *" audit "*) echo "Audited 1 package. No vulnerabilities found." ;;',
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

function denoResponders(
  auditOut = "Audited 1 package. No vulnerabilities found.\n",
  auditStatus = 0,
  version = "2.9.9",
): Row[] {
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

    const secretFail = makeCtx(emptyRepo, trivyResponders(HIGH_SECRET_REPORT, 1), {
      gateDeclarations: [{ gate: "G11", stage: "ci", leg: "linux-x64", status: "n/a", reason }],
    });
    expect((await runG11Trivy(secretFail.ctx)).status).toBe("fail");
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
});
