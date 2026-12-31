import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { sha256Hex } from "../src/core/hash.ts";
import type { ExecHost } from "../src/exec.ts";
import { embeddedSchemaDigests } from "../src/release/assemble.ts";
import {
  auditCompileImportGraph,
  buildCompileInvocationPlan,
  compileReleaseBinary,
  inspectEmbeddedCompileReport,
  validateCompileFlags,
} from "../src/release/compile.ts";
import {
  type LoadedReleasePolicy,
  loadReleasePolicy,
  RELEASE_PLATFORMS,
  type ReleasePlatform,
} from "../src/release/manifest.ts";
import { SCHEMA_NAMES } from "../src/schema.ts";
import { type Call, responderHost } from "./support/execHost.ts";
import { liveRepoFileReader } from "./support/strykerInPlaceOriginals.ts";
import { isUnderStryker } from "./support/timingBudget.ts";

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

function makeMinimalSourceRoot(): string {
  const dir = makeTempDir("superman-min-src-");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "main.ts"), "export {};\n");
  mkdirSync(join(dir, "schema"), { recursive: true });
  for (const name of SCHEMA_NAMES) {
    copyFileSync(join(REPO_ROOT, "schema", `${name}.v1.json`), join(dir, "schema", `${name}.v1.json`));
  }
  return dir;
}

function makeGraphFixture(files: Record<string, string>): string {
  const dir = makeTempDir("superman-graph-");
  mkdirSync(join(dir, "src"), { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return dir;
}

function listFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function makeLiveSourceRoot(): string {
  if (!isUnderStryker()) return REPO_ROOT;
  const reader = liveRepoFileReader(REPO_ROOT);
  const root = makeTempDir("superman-live-src-");
  for (const full of [...listFiles(join(REPO_ROOT, "src")), ...listFiles(join(REPO_ROOT, "schema"))]) {
    const rel = relative(REPO_ROOT, full).replaceAll("\\", "/");
    const bytes = reader(rel);
    if (bytes === undefined) throw new Error(`missing live repository file: ${rel}`);
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), bytes);
  }
  return root;
}

function makePinnedPolicyAndToolchain(platform: ReleasePlatform): {
  policy: LoadedReleasePolicy;
  denoBin: string;
  denortBin: string;
  denoZip: string;
  denortZip: string;
} {
  const base = loadReleasePolicy(REPO_ROOT);
  const toolsDir = makeTempDir(`superman-tools-${platform}-`);
  const denoBin = join(toolsDir, "deno");
  const denortBin = join(toolsDir, "denort");
  const denoZip = join(toolsDir, "deno.zip");
  const denortZip = join(toolsDir, "denort.zip");
  const denoBytes = Buffer.from(`fake-deno-${platform}\n`);
  const denortBytes = Buffer.from(`fake-denort-${platform}\n`);
  const denoZipBytes = Buffer.from(`fake-deno-zip-${platform}\n`);
  const denortZipBytes = Buffer.from(`fake-denort-zip-${platform}\n`);
  writeFileSync(denoBin, denoBytes, { mode: 0o755 });
  writeFileSync(denortBin, denortBytes, { mode: 0o755 });
  writeFileSync(denoZip, denoZipBytes);
  writeFileSync(denortZip, denortZipBytes);

  const orig = base.targetsByPlatform[platform];
  const patchedTarget = {
    ...orig,
    deno: { ...orig.deno, sha256: sha256Hex(denoZipBytes), binarySha256: sha256Hex(denoBytes) },
    denort: { ...orig.denort, sha256: sha256Hex(denortZipBytes), binarySha256: sha256Hex(denortBytes) },
  };
  const policy: LoadedReleasePolicy = {
    ...base,
    targetsByPlatform: { ...base.targetsByPlatform, [platform]: patchedTarget },
  };
  return { policy, denoBin, denortBin, denoZip, denortZip };
}

test("buildCompileInvocationPlan supports all 3 targets, verifies exact digests, and builds neutralized env -i argv", () => {
  const minSourceRoot = makeMinimalSourceRoot();
  const liveRoot = makeLiveSourceRoot();
  for (const platform of RELEASE_PLATFORMS) {
    const { policy, denoBin, denortBin, denoZip, denortZip } = makePinnedPolicyAndToolchain(platform);
    const outDir = makeTempDir(`superman-out-${platform}-`);
    const plan = buildCompileInvocationPlan({
      policy,
      platform,
      sourceRoot: platform === "darwin-arm64" ? liveRoot : minSourceRoot,
      outputBinaryPath: join(outDir, "bin", "superman"),
      denoBin,
      denortBin,
      denoZipPath: denoZip,
      denortZipPath: denortZip,
      denoDir: join(outDir, "deno-dir"),
      callerEnv: {
        PATH: "/usr/bin:/bin",
        HOME: outDir,
        TMPDIR: outDir,
        DENO_V8_FLAGS: "--must-be-scrubbed",
        DENO_PERMISSION_BROKER_PATH: "/evil/broker",
        GH_TOKEN: "ghp_must_be_scrubbed",
        NODE_OPTIONS: "--evil",
      },
    });
    expect(plan.platform).toBe(platform);
    expect(plan.denoTarget).toBe(policy.targetsByPlatform[platform].denoTarget);
    expect(plan.capabilityProfile).toBe("forgeCli");
    expect(plan.denortZipVerified).toBe(true);
    expect(plan.denortZipSha256).toBe(policy.targetsByPlatform[platform].denort.sha256);
    expect(plan.auditedModules).toContain("src/main.ts");
    if (platform === "darwin-arm64") expect(plan.auditedModules).toContain("src/cli.ts");
    expect(plan.embeddedSchemaDigests).toEqual(embeddedSchemaDigests());
    expect(plan.neutralizedEnv).toEqual({
      DENO_DIR: join(outDir, "deno-dir"),
      DENO_NO_PACKAGE_JSON: "1",
      DENO_NO_PROMPT: "1",
      DENO_NO_UPDATE_CHECK: "1",
      DENORT_BIN: plan.neutralizedEnv.DENORT_BIN,
      HOME: outDir,
      PATH: "/usr/bin:/bin",
      TMPDIR: outDir,
    });
    expect(plan.compileArgv).toContain("--cached-only");
    expect(plan.compileArgv).toContain("--include");
    expect(plan.compileArgv).toContain("schema");
    expect(plan.compileArgv).toContain("--allow-net=api.github.com");
    expect(plan.launchArgv.slice(0, 2)).toEqual(["/usr/bin/env", "-i"]);
  }
});

test("buildCompileInvocationPlan rejects mismatched deno and denort binary digests, unsupported platforms, extraFlags, and missing or symlinked inputs", () => {
  const realPolicy = loadReleasePolicy(REPO_ROOT);
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-neg-");
  const wrongDeno = join(outDir, "wrong-deno");
  const wrongDenoBytes = Buffer.from("wrong-deno-bytes\n");
  writeFileSync(wrongDeno, wrongDenoBytes, { mode: 0o755 });
  const dummyDenort = join(outDir, "denort");
  writeFileSync(dummyDenort, "wrong");
  expect(() =>
    buildCompileInvocationPlan({
      policy: realPolicy,
      platform: "darwin-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin: wrongDeno,
      denortBin: dummyDenort,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow(
    `compiler deno (darwin-arm64) sha256 mismatch: got ${sha256Hex(wrongDenoBytes)}, expected ${realPolicy.targetsByPlatform["darwin-arm64"].deno.binarySha256}`,
  );

  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-x64");
  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin: dummyDenort,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("target denort (linux-x64) sha256 mismatch");

  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "win32-x64" as ReleasePlatform,
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("unsupported compile target platform");

  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      extraFlags: ["--minify"],
    }),
  ).toThrow("uncontrolled compile flag override is forbidden");

  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      extraFlags: ["--allow-ffi"],
    }),
  ).toThrow("forbidden flag rejected");

  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: makeTempDir("superman-no-entry-"),
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("compile entrypoint missing");

  const symEntrySrc = makeTempDir("superman-sym-entry-");
  mkdirSync(join(symEntrySrc, "src"), { recursive: true });
  symlinkSync(join(minSourceRoot, "src", "main.ts"), join(symEntrySrc, "src", "main.ts"));
  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: symEntrySrc,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("symlink");

  const missingSchemaSrc = makeTempDir("superman-no-schema-");
  mkdirSync(join(missingSchemaSrc, "src"), { recursive: true });
  writeFileSync(join(missingSchemaSrc, "src", "main.ts"), "export {};\n");
  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: missingSchemaSrc,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("compile source is missing required schema");

  mkdirSync(join(missingSchemaSrc, "schema"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "schema", "config.v1.json"), join(missingSchemaSrc, "schema", "config.v1.json"));
  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: missingSchemaSrc,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("symlink");

  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin: outDir,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("not a regular file");

  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin: join(outDir, "missing-deno"),
      denortBin,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("missing or unreadable");
});

test("buildCompileInvocationPlan treats an empty extraFlags array as a no-op", () => {
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-empty-flags-");
  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-x64");
  expect(
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      extraFlags: [],
    }).platform,
  ).toBe("linux-x64");
});

test("buildCompileInvocationPlan rejects tampered denoZipPath and denortZipPath archives before spawning", () => {
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-zip-");
  const { policy, denoBin, denortBin, denoZip, denortZip } = makePinnedPolicyAndToolchain("linux-x64");
  const badZip = join(outDir, "bad.zip");
  writeFileSync(badZip, "tampered");
  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoZipPath: badZip,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("compiler deno zip (linux-x64) sha256 mismatch");
  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-x64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoZipPath: denoZip,
      denortZipPath: badZip,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("target denort zip (linux-x64) sha256 mismatch");
  expect(denortZip).toBeTruthy();
});

test("buildCompileInvocationPlan rejects an in-memory policy carrying an unapproved --allow-net flag", () => {
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-net-");
  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-x64");
  const badNetPolicy = structuredClone(policy);
  badNetPolicy.manifest.compileRecipe.capabilities.permissionFlags.push("--allow-net=evil.example");
  expect(() =>
    buildCompileInvocationPlan({
      policy: badNetPolicy,
      platform: "linux-x64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman"),
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("unapproved network capability");
});

test("validateCompileFlags accepts approved compile argv and rejects missing, duplicate, unapproved, or forbidden flags", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const validFlags = [
    "--no-prompt",
    "--no-config",
    "--no-lock",
    "--no-npm",
    "--no-remote",
    "--cached-only",
    "--target",
    "x86_64-unknown-linux-gnu",
    "--include",
    "schema",
    "--allow-read",
    "--allow-write",
    "--allow-env",
    "--allow-run",
    "--allow-net=api.github.com",
    "--output",
    "/tmp/out/superman",
  ];
  const makeArgv = (flags: string[], entry = "src/main.ts", subcommand = "compile"): string[] => [
    "/opt/deno",
    subcommand,
    ...flags,
    entry,
  ];
  const valid = makeArgv(validFlags);

  expect(() => validateCompileFlags(valid, policy)).not.toThrow();
  expect(() => validateCompileFlags(valid, policy, "x86_64-unknown-linux-gnu")).not.toThrow();
  expect(() => validateCompileFlags(["", "compile", ...validFlags, "src/main.ts"], policy)).toThrow(
    "invalid compile binary path",
  );
  expect(() => validateCompileFlags(["-deno", "compile", ...validFlags, "src/main.ts"], policy)).toThrow(
    "invalid compile binary path",
  );
  expect(() =>
    validateCompileFlags(
      makeArgv(validFlags.filter((f: string) => f !== "--target" && f !== "x86_64-unknown-linux-gnu")),
      policy,
    ),
  ).toThrow("exact --target");
  expect(() =>
    validateCompileFlags(
      makeArgv(validFlags.map((f: string) => (f === "x86_64-unknown-linux-gnu" ? "bogus-unknown-target" : f))),
      policy,
    ),
  ).toThrow("unapproved --target");
  expect(() => validateCompileFlags(makeArgv([...validFlags, "--cached-only"]), policy)).toThrow(
    "duplicate compile flag",
  );
  expect(() => validateCompileFlags(makeArgv([...validFlags, "--include", "schema"]), policy)).toThrow(
    "duplicate --include",
  );
  expect(() =>
    validateCompileFlags(
      makeArgv(validFlags.map((f: string) => (f === "/tmp/out/superman" ? "/tmp/out\nbad" : f))),
      policy,
    ),
  ).toThrow("unsafe --output path");
  expect(() => validateCompileFlags(["/opt/deno"], policy)).toThrow('exact "compile" subcommand');
  expect(() => validateCompileFlags(makeArgv(validFlags, "src/main.ts", "run"), policy)).toThrow(
    'exact "compile" subcommand',
  );
  expect(() => validateCompileFlags(makeArgv(validFlags, "src/evil.ts"), policy)).toThrow(
    "compile argv entrypoint must be src/main.ts",
  );
  expect(() => validateCompileFlags(makeArgv([...validFlags, "src/extra.ts"]), policy)).toThrow(
    "unexpected positional argument",
  );
  expect(() =>
    validateCompileFlags(
      makeArgv(validFlags.filter((f: string) => f !== "--output" && f !== "/tmp/out/superman")),
      policy,
    ),
  ).toThrow("exact --output <path>");
  expect(() => validateCompileFlags(makeArgv([...validFlags, "--output", "/tmp/other"]), policy)).toThrow(
    "exact --output <path>",
  );
  expect(() => validateCompileFlags(makeArgv([...validFlags, "--output"]), policy)).toThrow(
    "missing value for --output",
  );
  expect(() => validateCompileFlags(makeArgv([...validFlags, "--output", "--cached-only"]), policy)).toThrow(
    "missing value for --output",
  );
  expect(() => validateCompileFlags(makeArgv(validFlags.filter((f: string) => f !== "--no-prompt")), policy)).toThrow(
    "missing required isolation flag",
  );
  expect(() => validateCompileFlags(makeArgv(validFlags.filter((f: string) => f !== "--allow-read")), policy)).toThrow(
    "missing required capability flag",
  );
  expect(() => validateCompileFlags(makeArgv(validFlags.filter((f: string) => f !== "--cached-only")), policy)).toThrow(
    "--cached-only",
  );
  expect(() =>
    validateCompileFlags(makeArgv(validFlags.filter((f: string) => f !== "--include" && f !== "schema")), policy),
  ).toThrow("--include schema");
  expect(() => validateCompileFlags(makeArgv([...validFlags, "--include", "node_modules"]), policy)).toThrow(
    "unapproved --include value: node_modules",
  );
  expect(() => validateCompileFlags(makeArgv([...validFlags, "--include"]), policy)).toThrow(
    "unapproved --include value: undefined",
  );
  expect(() => validateCompileFlags(makeArgv(["--minify", ...validFlags]), policy)).toThrow("unapproved compile flag");
  const noTargetFlags = validFlags.filter((f: string) => f !== "--target" && f !== "x86_64-unknown-linux-gnu");
  expect(() =>
    validateCompileFlags(makeArgv([...noTargetFlags, "--target"]), policy, "x86_64-unknown-linux-gnu"),
  ).toThrow("missing value for --target");
  expect(() =>
    validateCompileFlags(makeArgv([...noTargetFlags, "--target", "--cached-only"]), policy, "x86_64-unknown-linux-gnu"),
  ).toThrow("missing value for --target");
  expect(() =>
    validateCompileFlags(
      makeArgv([...noTargetFlags, "--target", "aarch64-apple-darwin"]),
      policy,
      "x86_64-unknown-linux-gnu",
    ),
  ).toThrow("exact --target x86_64-unknown-linux-gnu");
  expect(() =>
    validateCompileFlags(
      makeArgv([...noTargetFlags, "--target", "x86_64-unknown-linux-gnu", "--target", "x86_64-unknown-linux-gnu"]),
      policy,
      "x86_64-unknown-linux-gnu",
    ),
  ).toThrow("exact --target x86_64-unknown-linux-gnu");
  expect(() => validateCompileFlags(makeArgv([...validFlags, "--minify"]), policy)).toThrow("unapproved compile flag");
  expect(() => validateCompileFlags(makeArgv([...validFlags, "--allow-net"]), policy)).toThrow(
    "unapproved network capability",
  );
  expect(() => validateCompileFlags(makeArgv([...validFlags, "--allow-net=evil.example"]), policy)).toThrow(
    "unapproved network capability",
  );
  expect(() => validateCompileFlags(makeArgv([...validFlags, ["--allow", "all"].join("-")]), policy)).toThrow(
    "forbidden flag",
  );
});

test("inspectEmbeddedCompileReport accepts ANSI-colored and NO_COLOR compile trees without false positives", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const esc = String.fromCharCode(0x1b);
  const realDenoAnsiReport = [
    `${esc}[0m${esc}[32mCheck${esc}[0m src/main.ts`,
    `${esc}[0m${esc}[32mCompile${esc}[0m src/main.ts to file:///tmp/test/out/superman`,
    `${esc}[0m${esc}[32mEmit${esc}[0m /tmp/test/out/superman (70MB)`,
    "",
    "Embedded Files",
    "",
    "superman",
    `${esc}[0m${esc}[38;5;245m├──${esc}[0m schema/* (24.02KB)`,
    "└─┬ src (2.09MB)",
    "  ├── audit.ts (33.39KB)",
    "  ├─┬ gates (1.26MB)",
    "  │ ├── broadAudit.ts (66.02KB)",
    "  │ ├── jscpd.ts (56.19KB)",
    "  │ └─┬ sub (1.2KB)",
    "  │   └── leaf.ts (512B)",
    "  ├── commands/* (35.11KB)",
    "  └── cli.ts (10.5 KB)",
    "├─┬ skills (4KB)",
    "│ └── ship/* (2KB)",
    "",
    "Files: 64",
    "Size: 2.11MB",
    "Metadata: 1.25KB",
    "Remote modules: 12B",
  ].join("\n");
  const ansiRes = inspectEmbeddedCompileReport(realDenoAnsiReport, policy);
  expect(ansiRes.ok, ansiRes.violations.join("\n")).toBe(true);
  expect(ansiRes.lines).toContain("Check src/main.ts");
  expect(ansiRes.lines).toContain("Metadata: 1.25KB");
  expect(ansiRes.lines).toContain("Remote modules: 12B");

  const noColorRes = inspectEmbeddedCompileReport(
    [
      "Check src/main.ts",
      "Compile file:///tmp/test/workspace/src/main.ts to /tmp/test/out/superman",
      "Emit /tmp/test/out/superman (70MB)",
      "  Embedded Files  ",
      "",
      "├─ schema",
      "├─ schema/* (24KB)",
      "└─ schema/config.v1.json (4.2 KB)",
      "  src/main.ts(1KB)  ",
      "  src/cli.ts (512B)",
      "Files: 5",
      "Size: 25KB",
    ].join("\r\n"),
    policy,
  );
  expect(noColorRes.ok, noColorRes.violations.join("\n")).toBe(true);
  expect(noColorRes.lines).toContain("Embedded Files");
  expect(noColorRes.lines).toContain("├─ schema/* (24KB)");
});

test("inspectEmbeddedCompileReport accepts captured Deno 2.9.9 compile output with collapsed directories", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const capturedReal = readFileSync(join(REPO_ROOT, "test/fixtures/deno-2.9.9-embedded-files.txt"), "utf8");
  const capturedRes = inspectEmbeddedCompileReport(capturedReal, policy);
  expect(capturedRes.ok, capturedRes.violations.join("\n")).toBe(true);
  expect(capturedRes.lines).toContain("Embedded Files");
  expect(capturedRes.lines.some((line: string) => line.startsWith("└─┬ src"))).toBe(true);
  expect(capturedRes.lines.some((line: string) => line.includes("commands/*"))).toBe(true);
});

test("inspectEmbeddedCompileReport rejects malformed trees and forbidden embedded directories or modules", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  for (const [label, tree] of [
    ["nested node_modules dir", "Embedded Files\nsuperman\n└─┬ node_modules (5MB)\n  └── pkg.js (1KB)\n"],
    ["nested test file in src", "Embedded Files\nsuperman\n└─┬ src (10KB)\n  └── foo.test.ts (1KB)\n"],
    ["nested vitest dir in src", "Embedded Files\nsuperman\n└─┬ src (10KB)\n  └─┬ VITEST (2KB)\n"],
    ["src/VITEST wildcard", "Embedded Files\nsuperman\n├── src/VITEST/* (2KB)\n"],
    [
      "tree depth unwind catches sibling forbidden skill",
      "Embedded Files\nsuperman\n└─┬ skills (4KB)\n  ├─┬ ship (2KB)\n  │ └── SKILL.md (1KB)\n  └── other-skill/a.md (1KB)\n",
    ],
    ["root label without Embedded Files header", "superman\n├── schema/* (2KB)\n"],
    ["root label after Files banner exits tree", "Embedded Files\nFiles: 1\nsuperman\n├── schema/* (2KB)\n"],
    ["two consecutive root labels", "Embedded Files\nsuperman\nrogue\n├── schema/* (2KB)\n"],
    ["root label after tree entry", "Embedded Files\n├── schema/* (2KB)\nrogue\n├── schema/* (2KB)\n"],
    ["nested forbidden skill", "Embedded Files\nsuperman\n└─┬ skills (4KB)\n  └── implement-spec/* (1KB)\n"],
    ["wildcard entire skills/*", "Embedded Files\nsuperman\n├── skills/* (4KB)\n"],
    ["traversal dir", "Embedded Files\nsuperman\n└─┬ ../escape (4KB)\n  └── a.ts (1KB)\n"],
    ["package.json after Embedded Files without tree", "Embedded Files\npackage.json\n"],
    ["size-suffixed fake root label", "Embedded Files\nsuperman (1KB)\n├── schema/* (2KB)\n"],
    ["slash in fake root label", "Embedded Files\na/b\n├── schema/* (2KB)\n"],
    ["dir node with empty name", "Embedded Files\n├─┬  (1KB)\n"],
    ["odd-space indented tree branch", "Embedded Files\n ├── schema/* (2KB)\n"],
    ["prefixed tree branch without line start", "Embedded Files\nevil├── schema/* (2KB)\n"],
  ] as const) {
    const res = inspectEmbeddedCompileReport(tree, policy);
    expect(res.ok, label).toBe(false);
    expect(res.violations.length, label).toBeGreaterThanOrEqual(1);
  }

  const rootResetAfterScheme = inspectEmbeddedCompileReport(
    "Embedded Files\nsuperman\n├── npm:evil\nrogue\n├── schema/* (2KB)\n",
    policy,
  );
  expect(rootResetAfterScheme.ok).toBe(false);
  expect(rootResetAfterScheme.violations).toHaveLength(2);

  const nonStartBranchAfterRoot = inspectEmbeddedCompileReport("Embedded Files\nsuperman\nfoo├bar\n", policy);
  expect(nonStartBranchAfterRoot.ok).toBe(false);
  expect(nonStartBranchAfterRoot.violations).toHaveLength(2);

  const schemeBanner = inspectEmbeddedCompileReport("Emit HTTPS://evil.invalid/superman", policy);
  expect(schemeBanner.ok).toBe(false);
  expect(schemeBanner.violations).toEqual([
    "forbidden remote or package reference in compile output: Emit HTTPS://evil.invalid/superman",
  ]);
});

test("inspectEmbeddedCompileReport rejects forbidden dev, config, package, and remote specifier lines", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  for (const badLine of [
    "node_modules/vitest/index.js",
    "test/cli.test.ts",
    ".scratch/superman-v0/spec.md",
    ".archgate/adrs/SUP-001.md",
    ".github/workflows/ci.yml",
    "src/foo.test.ts",
    "stryker.config.mjs",
    "biome.json",
    "knip.json",
    ".jscpd.json",
    "package.json",
    ".env.local",
    "(vitest)",
    "schema/config(1KB).v1.json",
    "schema/config .v1.json",
    "npm:chalk@5.0.0",
    "jsr:@std/path",
    "http://example.invalid/mod.ts",
    "https://deno.land/std/path.ts",
    "data:text/javascript,export default 1",
    "blob:https://example.invalid/1",
    "@vitest/runner",
    "vitest/dist/index.js",
  ]) {
    const res = inspectEmbeddedCompileReport(badLine, policy);
    expect(res.ok, badLine).toBe(false);
    expect(res.violations).toHaveLength(1);
  }
});

test("auditCompileImportGraph accepts REPO_ROOT with only non-test TypeScript modules under src", () => {
  const realAudited = auditCompileImportGraph(makeLiveSourceRoot(), "src/main.ts");
  expect(realAudited).toContain("src/main.ts");
  expect(realAudited).toContain("src/cli.ts");
  expect(realAudited.every((p: string) => p.startsWith("src/") && p.endsWith(".ts") && !p.endsWith(".test.ts"))).toBe(
    true,
  );
});

test("auditCompileImportGraph accepts valid syntax with comments, templates, regexes, re-exports, and transitive local imports", () => {
  const validGraph = makeGraphFixture({
    "src/main.ts": [
      'import "./side.ts";',
      "/*",
      'import "npm:ignored";',
      "*/",
      'const a = 1; // comment; import "https://ignored.invalid/x.ts";',
      'const escapedStr = "hello \\" ; import \'npm:not-real\'";',
      "const escapedSingle = 'hello \\' ; import \"npm:not-real\"';",
      "const plainImportStr = 'x; import \"npm:not-real\"';",
      "const plainDynamicStr = 'import(\"npm:not-real\")';",
      "const plainExportStr = \"export * from 'npm:not-real'\";",
      "const xfrom = 'import(\"npm:not-real\")';",
      "const paddingForCursorOffset = 'import(\"npm:not-real\")';",
      "const reimportCall = myimport('import(\"npm:not-real\")');",
      'const sep = imp"x"ort(1);',
      'const notSideEffect = obj.import "npm:not-real";',
      `const multiTemplate = \`line1\nimport x from "npm:not-real"\n\\\` still template\n${"$"}{({ k: 1 }).k}\nline3\`;`,
      'const tplBracesOutside = `prefix { import("npm:not-real") } suffix`;',
      `const tplNestedImportMeta = \`${"$"}{import.meta.url ? from "npm:not-real" : { a: 1 }}\`;`,
      'const re1 = /\\/[/"\\]]/gu;',
      "const div = (10) / 2;",
      "export function testRegex() { return /'/; }",
      'const obj = { import: (x: string) => x }; obj.import("npm:method-not-dynamic");',
      'export const from = "not-a-module";',
      'export async function asyncDecl() { const from = "not-a-module"; return from; }',
      "export function* from() { yield 1; }",
      'export type from = "not-a-module";',
      'import { readFileSync } from "node:fs";',
      'export type { DeepType } from "./deep.ts";',
      'export { helper } from"./helper.ts";',
      'import { from as fromHelper } from "./side.ts";',
      'import type require from "./side.ts";',
      "declare const okFlag: boolean;",
      "const module = 1;",
      "const requireVal = 1;",
      "export const metaUrl = import.meta.url;",
      'export const load = () => import( "./dyn-only.ts" );',
      "export const rf = readFileSync;",
      "function fromCall(x: number) { return x; }",
      "export { a, fromHelper, okFlag, module, requireVal };",
      "fromCall(1); export { rf }; from(1);",
    ].join("\n"),
    "src/side.ts": "export const s = 1; export const from = 2; export default 3;\n",
    "src/helper.ts": 'import { deep } from "./deep.ts"; export const helper = deep;\n',
    "src/deep.ts": "export type DeepType = number; export const deep = 2;\n",
    "src/dyn-only.ts": "export const d = 3;\nexport default require",
  });
  let validAudited: string[] | undefined;
  let validAuditErr: unknown;
  try {
    validAudited = auditCompileImportGraph(validGraph, "src/main.ts");
  } catch (error) {
    validAuditErr = error;
  }
  expect(validAuditErr).toBeUndefined();
  expect(validAudited).toEqual(["src/deep.ts", "src/dyn-only.ts", "src/helper.ts", "src/main.ts", "src/side.ts"]);
});

test("auditCompileImportGraph rejects forbidden specifiers, dynamic non-literal imports, unsafe entrypoints, and symlinked source trees", () => {
  const badGraphCases: Array<[string, Record<string, string>, string]> = [
    ["npm specifier", { "src/main.ts": 'import x from "npm:chalk";\n' }, "forbidden remote or package import"],
    ["jsr specifier", { "src/main.ts": 'import x from "jsr:@std/path";\n' }, "forbidden remote or package import"],
    [
      "http URL",
      { "src/main.ts": 'import x from "http://evil.invalid/a.ts";\n' },
      "forbidden remote or package import",
    ],
    [
      "single-quoted http URL",
      { "src/main.ts": "import x from 'http://evil.invalid/a.ts';\n" },
      "forbidden remote or package import",
    ],
    [
      "backtick URL before forbidden import",
      { "src/main.ts": 'const u = `http://example.invalid`; import x from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    ["multiline import from", { "src/main.ts": 'import x from\n"npm:evil";\n' }, "forbidden remote or package import"],
    ["multiline side-effect import", { "src/main.ts": 'import\n"npm:evil";\n' }, "forbidden remote or package import"],
    [
      "multiline dynamic import",
      { "src/main.ts": 'export const f = async () => await import\n("npm:evil");\n' },
      "forbidden remote or package import",
    ],
    [
      "post-block side-effect import",
      { "src/main.ts": 'if (true) {} import "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "post-block export star from",
      { "src/main.ts": 'function f() {} export * from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "multiline export type re-export",
      { "src/main.ts": 'export type { X } from\n"npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "dynamic import inside template interpolation",
      { "src/main.ts": `export const s = async () => \`x ${"$"}{await import("npm:evil")}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "dynamic import inside nested-brace template interpolation",
      { "src/main.ts": `export const s = async () => \`x ${"$"}{(() => { return import("npm:evil"); })()}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "dynamic import after nested brace inside template interpolation",
      { "src/main.ts": `export const s = async () => \`x ${"$"}{({ a: 1 }, await import("npm:evil"))}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "double-slash inside string before forbidden import",
      { "src/main.ts": 'const u = "http://example.invalid"; import x from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "comment between from and specifier",
      { "src/main.ts": 'import x from /* keep specifier */ "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "single-quote regex before next-line single-quoted import",
      { "src/main.ts": "const r = /'/;\nimport x from 'npm:evil';\n" },
      "forbidden remote or package import",
    ],
    [
      "double-quote regex before next-line double-quoted import",
      { "src/main.ts": 'const r = /"/;\nimport x from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "dynamic import after double-quoted closing brace inside template interpolation",
      { "src/main.ts": `export const s = async () => \`${"$"}{"}" + await import("npm:evil")}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "dynamic import after single-quoted closing brace inside template interpolation",
      { "src/main.ts": `export const s = async () => \`${"$"}{'}' + await import("npm:evil")}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "dynamic import after escaped quote and brace inside template interpolation string",
      { "src/main.ts": `export const s = async () => \`${"$"}{"\\"}" + await import("npm:evil")}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "dynamic import inside template surrounded by apostrophes",
      { "src/main.ts": `export const s = async () => \`don't ${"$"}{await import("npm:evil")} can't\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "dynamic import inside template surrounded by double quotes",
      { "src/main.ts": `export const s = async () => \`say "${"$"}{await import("npm:evil")}" now\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "dynamic import after regex escape inside template interpolation",
      { "src/main.ts": `export const s = async () => \`x ${"$"}{/\\d/ && await import("npm:evil")}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "dynamic import after closing brace outside template interpolation",
      { "src/main.ts": `export const s = async () => \`prefix } ${"$"}{await import("npm:evil")}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "dynamic import before unquoted dollar-brace regex inside template interpolation",
      { "src/main.ts": `export const s = async () => \`x ${"$"}{await import("npm:evil") && /${"$"}{/}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "second template interpolation side-effect import catches exprStart offset",
      { "src/main.ts": `export const s = \`xx${"$"}{1}yy${"$"}{import "npm:evil"}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "transitive multiline forbidden import",
      { "src/main.ts": 'import "./helper.ts";\n', "src/helper.ts": 'import x from\n"npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "unclosed slash fails closed as unterminated syntax",
      { "src/main.ts": 'const x = a + / 2\nimport "npm:evil";\n' },
      "unterminated or malformed syntax",
    ],
    [
      "division slash before import still catches forbidden import",
      { "src/main.ts": 'const x = a / 2\nimport "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "https URL",
      { "src/main.ts": 'import x from "https://evil.invalid/a.ts";\n' },
      "forbidden remote or package import",
    ],
    [
      "indented static import",
      { "src/main.ts": '  import x from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    ["no-space static from", { "src/main.ts": 'import x from"npm:evil";\n' }, "forbidden remote or package import"],
    ["indented side-effect import", { "src/main.ts": '  import "npm:evil";\n' }, "forbidden remote or package import"],
    ["no-space side-effect import", { "src/main.ts": 'import"npm:evil";\n' }, "forbidden remote or package import"],
    [
      "dynamic forbidden specifier",
      { "src/main.ts": 'export const f = () => import("npm:evil");\n' },
      "forbidden remote or package import",
    ],
    ["bare specifier", { "src/main.ts": 'import x from "vitest";\n' }, "forbidden bare or non-relative import"],
    [
      "escape to test/",
      { "src/main.ts": 'import x from "../test/cli.test.ts";\n', "test/cli.test.ts": "export default 1;\n" },
      "escapes allowlisted src/*.ts boundary",
    ],
    [
      "import test file",
      { "src/main.ts": 'import x from "./foo.test.ts";\n', "src/foo.test.ts": "export default 1;\n" },
      "escapes allowlisted src/*.ts boundary",
    ],
    [
      "import non-ts file",
      { "src/main.ts": 'import x from "./data.json";\n', "src/data.json": "{}\n" },
      "escapes allowlisted src/*.ts boundary",
    ],
    ["missing local module", { "src/main.ts": 'import x from "./absent.ts";\n' }, "missing or not a regular file"],
    [
      "dynamic non-literal import",
      { "src/main.ts": "const pkgName = './a.ts'; export const f = () => import(pkgName);\n" },
      "dynamic non-literal import is forbidden",
    ],
    [
      "dynamic template literal import",
      { "src/main.ts": "export const f = () => import(`./a.ts`);\n" },
      "dynamic non-literal import is forbidden",
    ],
    [
      "dynamic prefix expression",
      { "src/main.ts": 'export const f = (p: string) => import(p + "./a.ts");\n' },
      "dynamic non-literal import is forbidden",
    ],
    [
      "dynamic prefix with keyword before literal",
      { "src/main.ts": 'export const f = () => import(from "./a.ts");\n' },
      "dynamic non-literal import is forbidden",
    ],
    [
      "dynamic suffix expression",
      { "src/main.ts": 'export const f = (s: string) => import("./a.ts" + s);\n' },
      "dynamic non-literal import is forbidden",
    ],
    [
      "nested template literal hiding static import",
      { "src/main.ts": `const a = \`${"$"}{\`hello\`}\`;\nimport "npm:evil";\nconst b = \`${"$"}{\`world\`}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "nested template literal hiding inner dynamic import",
      { "src/main.ts": `export const f = () => \`outer ${"$"}{\`inner ${"$"}{import("npm:evil")}\`}\`;\n` },
      "forbidden remote or package import",
    ],
    [
      "backtick regex literals hiding static import",
      { "src/main.ts": 'const r1 = /`/;\nimport "npm:evil";\nconst r2 = /`/;\n' },
      "forbidden remote or package import",
    ],
    [
      "double-quote regex literals on same line hiding import",
      { "src/main.ts": 'const r1 = /"/; import "npm:evil"; const r2 = /"/;\n' },
      "forbidden remote or package import",
    ],
    [
      "createRequire from node:module forbidden",
      { "src/main.ts": 'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\n' },
      "require / createRequire is forbidden",
    ],
    [
      "node:module forbidden even without createRequire",
      { "src/main.ts": 'import { builtinModules } from "node:module";\nexport const m = builtinModules;\n' },
      "forbidden node: built-in",
    ],
    [
      "node:child_process forbidden in compile graph",
      { "src/main.ts": 'import { execSync } from "node:child_process";\nexport const x = execSync;\n' },
      "forbidden node: built-in",
    ],
    [
      "direct require() call forbidden",
      { "src/main.ts": 'const x = require("vitest");\nexport default x;\n' },
      "require / createRequire is forbidden",
    ],
    [
      "imported *.test.ts is outside the compile boundary",
      { "src/main.ts": 'import "./leak.test.ts";\n', "src/leak.test.ts": "export const leak = 1;\n" },
      "import escapes allowlisted src/*.ts boundary",
    ],
    [
      "TypeScript import-equals require forbidden",
      { "src/main.ts": 'import x = require("./side.ts");\nexport default x;\n' },
      "require / createRequire is forbidden",
    ],
    [
      "file: scheme forbidden",
      { "src/main.ts": 'import x from "file:///etc/passwd";\n' },
      "forbidden remote or package import",
    ],
    [
      "data: scheme forbidden",
      { "src/main.ts": 'import x from "data:text/javascript,export default 1";\n' },
      "forbidden remote or package import",
    ],
    [
      "subpath # import forbidden",
      { "src/main.ts": 'import x from "#internal";\n' },
      "forbidden bare or non-relative import",
    ],
    [
      "query string in relative import forbidden",
      { "src/main.ts": 'import x from "./side.ts?v=1";\n', "src/side.ts": "export default 1;\n" },
      "unsafe import specifier",
    ],
    [
      "backslash escape obfuscation in specifier forbidden",
      { "src/main.ts": 'import x from "./\\x2e\\x2e/test/evil.ts";\n' },
      "unsafe import specifier",
    ],
    [
      "unicode-escaped import keyword forbidden",
      { "src/main.ts": '\\u0069mport "npm:evil";\n' },
      "unicode-escaped identifier",
    ],
    [
      "triple-slash reference path directive forbidden",
      { "src/main.ts": '/// <reference path="../outside.d.ts" />\nexport {};\n' },
      "triple-slash reference directive is forbidden",
    ],
    [
      "triple-slash reference without space forbidden",
      { "src/main.ts": '///<reference path="../outside.d.ts" />\nexport {};\n' },
      "triple-slash reference directive is forbidden",
    ],
    [
      "non-literal specifier after from fails closed",
      { "src/main.ts": "import x from badIdent;\n" },
      "non-literal module specifier after 'from'",
    ],
    [
      "missing specifier at EOF after from fails closed",
      { "src/main.ts": "import x from" },
      "non-literal module specifier after 'from'",
    ],
    [
      "re-export after closed braces still catches forbidden import",
      { "src/main.ts": 'export { a };\nexport { b } from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "triple-slash reference types directive forbidden",
      { "src/main.ts": '/// <reference types="vitest" />\nexport {};\n' },
      "triple-slash reference directive is forbidden",
    ],
    [
      "declare module forbidden",
      { "src/main.ts": 'declare module "npm:evil" { export const x: number; }\n' },
      "declare module is forbidden",
    ],
    [
      "import.meta.resolve forbidden",
      { "src/main.ts": 'export const u = import.meta.resolve("npm:evil");\n' },
      "import.meta.resolve is forbidden",
    ],
    [
      "dynamic import with second argument forbidden",
      {
        "src/main.ts": 'export const f = () => import("./side.ts", { with: { type: "json" } });\n',
        "src/side.ts": "export default 1;\n",
      },
      "dynamic non-literal import is forbidden",
    ],
    [
      "parenthesized dynamic import forbidden",
      { "src/main.ts": 'export const f = () => import(("./side.ts"));\n', "src/side.ts": "export default 1;\n" },
      "dynamic non-literal import is forbidden",
    ],
    [
      "export star as namespace from forbidden",
      { "src/main.ts": 'export * as ns from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "comment-interleaved side-effect import caught",
      { "src/main.ts": 'import /* sneaky */ "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "unterminated block comment fails closed",
      { "src/main.ts": '/* unterminated\nimport "npm:evil";\n' },
      "unterminated",
    ],
    ["unterminated template literal fails closed", { "src/main.ts": "const x = `unterminated;\n" }, "unterminated"],
    [
      "default import named async",
      { "src/main.ts": 'import async from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "namespace import named async",
      { "src/main.ts": 'import * as async from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "re-export namespace named async",
      { "src/main.ts": 'export * as async from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "type re-export namespace named async",
      { "src/main.ts": 'export type * as async from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
    [
      "default import named interface",
      { "src/main.ts": 'import interface from "npm:evil";\n' },
      "forbidden remote or package import",
    ],
  ];
  for (const [label, files, expectedMsg] of badGraphCases) {
    const dir = makeGraphFixture(files);
    expect(() => auditCompileImportGraph(dir, "src/main.ts"), label).toThrow(expectedMsg);
  }
  const unsafeEntryRoot = makeGraphFixture({ "src/main.ts": "export {};\n" });
  expect(() => auditCompileImportGraph(unsafeEntryRoot, "../src/main.ts")).toThrow(
    "compile entrypoint: unsafe relative path",
  );

  expect(() => auditCompileImportGraph(makeTempDir("superman-nosrc-"), "src/main.ts")).toThrow(
    "compile source is missing src/ directory",
  );
  const symSrcDir = makeTempDir("superman-symsrc-");
  symlinkSync(join(REPO_ROOT, "src"), join(symSrcDir, "src"));
  expect(() => auditCompileImportGraph(symSrcDir, "src/main.ts")).toThrow("symlink");
  const symInsideSrc = makeGraphFixture({ "src/main.ts": "export {};\n" });
  symlinkSync(join(REPO_ROOT, "src", "main.ts"), join(symInsideSrc, "src", "link.ts"));
  expect(() => auditCompileImportGraph(symInsideSrc, "src/main.ts")).toThrow("symlink");
  const missingEntry = makeGraphFixture({ "src/other.ts": "export {};\n" });
  expect(() => auditCompileImportGraph(missingEntry, "src/main.ts")).toThrow(
    "compile entrypoint is not a regular file under src/",
  );
});

test("compileReleaseBinary runs version probe, executes compile, and returns verified record for REPO_ROOT", async () => {
  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-arm64");
  const outDir = makeTempDir("superman-compile-run-");
  const outBin = join(outDir, "bin", "superman");

  const okHost = responderHost([
    [
      (c: Call) => c.args.includes("--version"),
      { status: 0, stdout: "deno  2.9.9 (stable, release, aarch64-unknown-linux-gnu)\n" },
    ],
    [
      (c: Call) => c.args.includes("compile"),
      () => {
        writeFileSync(outBin, Buffer.from("compiled-elf-payload"), { mode: 0o755 });
        return { status: 0, stdout: "Embedded Files\nschema/* (24KB)\nsrc/main.ts (1KB)\n" };
      },
    ],
  ]);
  const record = await compileReleaseBinary({
    policy,
    platform: "linux-arm64",
    sourceRoot: makeLiveSourceRoot(),
    outputBinaryPath: outBin,
    denoBin,
    denortBin,
    denoDir: join(outDir, "deno-dir"),
    host: okHost.host,
  });
  expect(record.platform).toBe("linux-arm64");
  expect(record.binarySha256).toBe(sha256Hex("compiled-elf-payload"));
  expect(record.binaryBytes).toBe(20);
  expect(record.denortZipVerified).toBe(false);
  expect(record.denortZipSha256).toBeNull();
  expect(record.auditedModules).toContain("src/main.ts");
  expect(record.byteReproducibilityClaimed).toBe(false);
  expect(record.embeddedSchemaDigests).toEqual(embeddedSchemaDigests());
});

test("compileReleaseBinary reports ETIMEDOUT when a compile subprocess exceeds timeoutMs", async () => {
  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-arm64");
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-timeout-");
  const outBin = join(outDir, "bin", "superman");

  const hangingHost: ExecHost = {
    Command: class {
      spawn() {
        let finish!: (res: { code: number; signal: string | null }) => void;
        const status = new Promise<{ code: number; signal: string | null }>((r) => {
          finish = r;
        });
        const empty = () =>
          new ReadableStream<Uint8Array>({
            start(c) {
              c.close();
            },
          });
        return {
          pid: 1,
          stdout: empty(),
          stderr: empty(),
          status,
          kill(signal: string) {
            finish({ code: 0, signal });
          },
        };
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => process.cwd(),
  };
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: outBin,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      timeoutMs: 10,
      host: hangingHost,
    }),
  ).rejects.toThrow("ETIMEDOUT");
});

test("compileReleaseBinary rejects version probe non-zero exits, spawn errors, and version mismatches", async () => {
  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-arm64");
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-ver-");
  const outBin = join(outDir, "bin", "superman");

  const badVerExit = responderHost([
    [(c: Call) => c.args.includes("--version"), { status: 1, stderr: "  broken  \n" }],
  ]);
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: outBin,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      host: badVerExit.host,
    }),
  ).rejects.toThrow(/^compiler version probe failed: broken$/u);

  const errVerHost = responderHost([[(c: Call) => c.args.includes("--version"), { throwNotFound: true }]]);
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: outBin,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      host: errVerHost.host,
    }),
  ).rejects.toThrow("compiler version probe failed:");

  const wrongVer = responderHost([
    [(c: Call) => c.args.includes("--version"), { status: 0, stdout: "prefix deno 2.9.9\n" }],
  ]);
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: outBin,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      host: wrongVer.host,
    }),
  ).rejects.toThrow("compiler version mismatch: got undefined");
});

test("compileReleaseBinary rejects compile non-zero exits and spawn errors", async () => {
  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-arm64");
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-fail-");
  const outBin = join(outDir, "bin", "superman");

  const failCompile = responderHost([
    [(c: Call) => c.args.includes("--version"), { status: 0, stdout: "deno 2.9.9\n" }],
    [(c: Call) => c.args.includes("compile"), { status: 1, stderr: "  download refused  \n" }],
  ]);
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: outBin,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      host: failCompile.host,
    }),
  ).rejects.toThrow(/^compile failed for linux-arm64: download refused$/u);

  const errCompile = responderHost([
    [(c: Call) => c.args.includes("--version"), { status: 0, stdout: "deno 2.9.9\n" }],
    [(c: Call) => c.args.includes("compile"), { throwNotFound: true }],
  ]);
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: outBin,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      host: errCompile.host,
    }),
  ).rejects.toThrow("compile failed for linux-arm64:");
});

test("compileReleaseBinary rejects compile output naming a forbidden embedded dev module", async () => {
  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-arm64");
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-leak-");
  const outBin = join(outDir, "bin", "superman");

  const leakCompile = responderHost([
    [(c: Call) => c.args.includes("--version"), { status: 0, stdout: "deno 2.9.9\n" }],
    [(c: Call) => c.args.includes("compile"), { status: 0, stdout: "node_modules/vitest/index.js\n" }],
  ]);
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: outBin,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      host: leakCompile.host,
    }),
  ).rejects.toThrow("forbidden embedded module");
});

test("compileReleaseBinary rejects missing, symlinked, or empty output binaries after compile exits 0", async () => {
  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-arm64");
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-output-");

  const noOutPath = join(makeTempDir("superman-no-out-"), "superman");
  const okEmbeddedStdout = "Embedded Files\nschema/* (24KB)\nsrc/main.ts (1KB)\n";
  const noOutHost = responderHost([
    [(c: Call) => c.args.includes("--version"), { status: 0, stdout: "deno 2.9.9\n" }],
    [(c: Call) => c.args.includes("compile"), { status: 0, stdout: okEmbeddedStdout }],
  ]);
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: noOutPath,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      host: noOutHost.host,
    }),
  ).rejects.toThrow("compiled binary missing after compile");

  const symOutPath = join(makeTempDir("superman-sym-out-"), "superman");
  const symOutHost = responderHost([
    [(c: Call) => c.args.includes("--version"), { status: 0, stdout: "deno 2.9.9\n" }],
    [
      (c: Call) => c.args.includes("compile"),
      () => {
        symlinkSync(denoBin, symOutPath);
        return { status: 0, stdout: okEmbeddedStdout };
      },
    ],
  ]);
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: symOutPath,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      host: symOutHost.host,
    }),
  ).rejects.toThrow("symlink");

  const emptyOutPath = join(makeTempDir("superman-empty-out-"), "superman");
  const emptyOutHost = responderHost([
    [(c: Call) => c.args.includes("--version"), { status: 0, stdout: "deno 2.9.9\n" }],
    [
      (c: Call) => c.args.includes("compile"),
      () => {
        writeFileSync(emptyOutPath, Buffer.alloc(0));
        return { status: 0, stdout: okEmbeddedStdout };
      },
    ],
  ]);
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: emptyOutPath,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      host: emptyOutHost.host,
    }),
  ).rejects.toThrow("compiled binary is empty");
});

test("compileReleaseBinary rejects compile output missing the Embedded Files or schema embedding report", async () => {
  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-arm64");
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-report-");

  const silentOutPath = join(makeTempDir("superman-silent-out-"), "superman");
  const silentHost = responderHost([
    [(c: Call) => c.args.includes("--version"), { status: 0, stdout: "deno 2.9.9\n" }],
    [
      (c: Call) => c.args.includes("compile"),
      () => {
        writeFileSync(silentOutPath, Buffer.from("binary"), { mode: 0o755 });
        return { status: 0, stdout: "Emit superman\n" };
      },
    ],
  ]);
  await expect(
    compileReleaseBinary({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: silentOutPath,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
      host: silentHost.host,
    }),
  ).rejects.toThrow("compile output is missing Embedded Files");

  const partialReportOutPath = join(makeTempDir("superman-partial-report-"), "superman");
  for (const incompleteStdout of ["Embedded Files\nsrc/main.ts\n", "schema/config.v1.json\n"]) {
    const partialHost = responderHost([
      [(c: Call) => c.args.includes("--version"), { status: 0, stdout: "deno 2.9.9\n" }],
      [
        (c: Call) => c.args.includes("compile"),
        () => {
          writeFileSync(partialReportOutPath, Buffer.from("bin"));
          return { status: 0, stdout: incompleteStdout };
        },
      ],
    ]);
    await expect(
      compileReleaseBinary({
        policy,
        platform: "linux-arm64",
        sourceRoot: minSourceRoot,
        outputBinaryPath: partialReportOutPath,
        denoBin,
        denortBin,
        denoDir: join(outDir, "deno-dir"),
        host: partialHost.host,
      }),
    ).rejects.toThrow("missing Embedded Files / schema embedding report");
  }
});

test("inspectEmbeddedCompileReport rejects http remote references inside Embedded Files output", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const httpEmbedReport = inspectEmbeddedCompileReport("Embedded Files\nhttp://evil.example/mod.ts\n", policy);
  expect(httpEmbedReport.ok).toBe(false);
  expect(httpEmbedReport.violations.some((v: string) => v.includes("forbidden remote or package reference"))).toBe(
    true,
  );
});

test("buildCompileInvocationPlan rejects unsafe outputBinaryPath and denoDir paths", () => {
  const { policy, denoBin, denortBin } = makePinnedPolicyAndToolchain("linux-arm64");
  const minSourceRoot = makeMinimalSourceRoot();
  const outDir = makeTempDir("superman-compile-paths-");

  const preSymOut = join(makeTempDir("superman-presym-out-"), "superman");
  symlinkSync(denoBin, preSymOut);
  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: preSymOut,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("symlink");

  for (const forbiddenDir of ["src", "schema", "skills"]) {
    expect(() =>
      buildCompileInvocationPlan({
        policy,
        platform: "linux-arm64",
        sourceRoot: minSourceRoot,
        outputBinaryPath: join(minSourceRoot, forbiddenDir, "superman-out"),
        denoBin,
        denortBin,
        denoDir: join(outDir, "deno-dir"),
      }),
    ).toThrow("outputBinaryPath must not write inside source tree");
  }

  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: `${join(outDir, "superman")}\0bad`,
      denoBin,
      denortBin,
      denoDir: join(outDir, "deno-dir"),
    }),
  ).toThrow("control characters");

  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman-ctrl"),
      denoBin,
      denortBin,
      denoDir: `${join(outDir, "deno-dir")}\nbad`,
    }),
  ).toThrow("control characters");

  const preSymDenoDir = join(makeTempDir("superman-presym-denodir-"), "deno-dir");
  symlinkSync(outDir, preSymDenoDir);
  expect(() =>
    buildCompileInvocationPlan({
      policy,
      platform: "linux-arm64",
      sourceRoot: minSourceRoot,
      outputBinaryPath: join(outDir, "superman-new"),
      denoBin,
      denortBin,
      denoDir: preSymDenoDir,
    }),
  ).toThrow("symlink");
});
