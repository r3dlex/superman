import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import type { ReleasePlatform } from "../src/release/manifest.ts";
import {
  NPM_LAUNCHER_BIN_NAME,
  NPM_LAUNCHER_BIN_REL_PATH,
  NPM_LAUNCHER_PACKAGE_NAME,
  NPM_MIN_NODE_MAJOR,
  NPM_PLATFORM_SPECS,
  type NpmLauncherTemplateInput,
  renderNpmLauncher,
} from "../src/templates/npmLauncher.ts";
import { RELEASE_VERSION } from "../src/version.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEAD_REGISTRY = "http://127.0.0.1:1";
const HOST_PLATFORM_KEY = `${process.platform}-${process.arch}` as ReleasePlatform;
const LINUX_X64_PRELOAD =
  'Object.defineProperty(process,"platform",{value:"linux"});Object.defineProperty(process,"arch",{value:"x64"});';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BAD_LAUNCHER_VERSIONS = [
  "",
  "v0.1.0",
  "0.1.0/bad",
  "0.1.0!",
  "1.2",
  "01.0.0",
  "0.01.0",
  "0.0.01",
  "1.2.3-",
  "1.2.3-..",
  "1.2.3-.1",
  "1.2.3-1.",
  "1.2.3-01",
  "1.2.3-!bad",
  "1.2.3-bad!",
] as const;

const BAD_LAUNCHER_BINARIES = [
  "",
  "/abs",
  "../superman",
  "a\\b",
  "a//b",
  "./superman",
  "bad\nbin",
  "bad\0bin",
  "package.json",
] as const;

test("renderNpmLauncher is deterministic, free of comments/downloads/shells, and enforces strict SemVer", () => {
  const inputA: NpmLauncherTemplateInput = {
    version: "100.200.300-0.10.0a1.rc--1",
    binaryRelPath: "bin/superman",
    requiredAssetPaths: ["schema/config.v1.json", "LICENSE", "README.md", "LICENSE"],
    minNodeMajor: NPM_MIN_NODE_MAJOR,
  };
  const inputB: NpmLauncherTemplateInput = {
    version: "100.200.300-0.10.0a1.rc--1",
    binaryRelPath: "bin/superman",
    requiredAssetPaths: ["README.md", "LICENSE", "schema/config.v1.json"],
    minNodeMajor: 26,
  };
  const renderedA = renderNpmLauncher(inputA);
  expect(renderedA).toBe(renderNpmLauncher(inputB));
  expect(renderedA.startsWith("#!/usr/bin/env node\n")).toBe(true);
  expect(renderedA).toContain('import { spawnSync } from "node:child_process";');
  expect(renderedA).toContain("shell: false");
  expect(renderedA).not.toMatch(/\/\/|\/\*|\bfetch\b|\bhttps?\b|\bnet\b|\btls\b|\bdns\b|\bDeno\b|shell:\s*true/u);
  const defaultsRendered = renderNpmLauncher();
  expect(defaultsRendered).toContain(JSON.stringify(RELEASE_VERSION));
  expect(defaultsRendered).toContain('".claude-plugin/plugin.json"');
  expect(renderNpmLauncher({ minNodeMajor: 1 })).toContain("const MIN_NODE_MAJOR = 1;");
  expect(renderNpmLauncher({ version: "0.1.0--rc.1" })).toContain('"0.1.0--rc.1"');
  expect(renderNpmLauncher({ version: "0.1.0-alpha-" })).toContain('"0.1.0-alpha-"');

  for (const badVersion of BAD_LAUNCHER_VERSIONS) {
    expect(() => renderNpmLauncher({ version: badVersion }), badVersion).toThrow("invalid launcher version");
  }
  for (const badBin of BAD_LAUNCHER_BINARIES) {
    expect(() => renderNpmLauncher({ binaryRelPath: badBin }), badBin).toThrow("invalid launcher path (binaryRelPath)");
  }
  expect(() => renderNpmLauncher({ requiredAssetPaths: [] })).toThrow("requiredAssetPaths must be non-empty");
  for (const badAsset of ["", "../LICENSE", "a\\b", "a/./b", "bad\rpath", "package.json"]) {
    expect(() => renderNpmLauncher({ requiredAssetPaths: [badAsset] }), badAsset).toThrow(
      "invalid launcher path (requiredAssetPaths)",
    );
  }
  expect(() => renderNpmLauncher({ requiredAssetPaths: ["superman"] })).toThrow("collides with binary");
  for (const badMajor of [0, -1, 1.5, Number.NaN]) {
    expect(() => renderNpmLauncher({ minNodeMajor: badMajor }), String(badMajor)).toThrow("invalid minNodeMajor");
  }
});

function createMinimalInstalledFixture(platformKey: ReleasePlatform = HOST_PLATFORM_KEY): {
  root: string;
  binPath: string;
  launcherMjs: string;
  launcherDir: string;
  platformDir: string;
} {
  const root = makeTempDir("superman-npm-fast-tree-");
  const spec = NPM_PLATFORM_SPECS[platformKey];
  const launcherDir = join(root, "node_modules", NPM_LAUNCHER_PACKAGE_NAME);
  const platformDir = join(root, "node_modules", spec.packageName);
  const dotBinDir = join(root, "node_modules", ".bin");
  mkdirSync(join(launcherDir, "bin"), { recursive: true });
  mkdirSync(join(platformDir, "schema"), { recursive: true });
  mkdirSync(dotBinDir, { recursive: true });
  writeFileSync(
    join(launcherDir, "package.json"),
    `${JSON.stringify({
      name: "superman-ai",
      version: "0.1.0",
      type: "module",
      bin: { superman: "bin/superman.mjs" },
      optionalDependencies: { [spec.packageName]: "0.1.0" },
    })}\n`,
  );
  const launcherMjs = join(launcherDir, NPM_LAUNCHER_BIN_REL_PATH);
  writeFileSync(
    launcherMjs,
    renderNpmLauncher({ version: "0.1.0", requiredAssetPaths: ["LICENSE", "schema/config.v1.json"] }),
    { mode: 0o755 },
  );
  const binPath = join(dotBinDir, NPM_LAUNCHER_BIN_NAME);
  symlinkSync(join("..", NPM_LAUNCHER_PACKAGE_NAME, NPM_LAUNCHER_BIN_REL_PATH), binPath);
  writeFileSync(
    join(platformDir, "package.json"),
    `${JSON.stringify({
      name: spec.packageName,
      version: "0.1.0",
      os: [spec.os],
      cpu: [spec.cpu],
      ...("libc" in spec ? { libc: [spec.libc] } : {}),
    })}\n`,
  );
  writeFileSync(
    join(platformDir, "superman"),
    '#!/usr/bin/env node\nprocess.stdout.write("superman 0.1.0\\n");\nprocess.exit(0);\n',
    { mode: 0o755 },
  );
  writeFileSync(join(platformDir, "LICENSE"), "MIT License\n");
  writeFileSync(join(platformDir, "schema", "config.v1.json"), "{}\n");
  return { root, binPath, launcherMjs, launcherDir, platformDir };
}

function runLauncherWithPreload(
  binPath: string,
  preloadJs?: string,
  extraEnv: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const nodeArgs = preloadJs
    ? ["--import", `data:text/javascript,${encodeURIComponent(preloadJs)}`, binPath, "--version"]
    : [binPath, "--version"];
  const res = spawnSync(process.execPath, nodeArgs, {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", npm_config_registry: DEAD_REGISTRY, ...extraEnv },
    encoding: "utf8",
    shell: false,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function expectLauncherFailure(
  res: { status: number | null; stdout: string; stderr: string },
  expectedStderr: string,
): void {
  expect(res.status, res.stderr).toBe(2);
  expect(res.stdout, res.stderr).toBe("");
  expect(res.stderr).toContain(expectedStderr);
}

test("rendered launcher executes valid binary and fails closed on unsupported platforms and incompatible Node/npm invocations", () => {
  const tree = createMinimalInstalledFixture();
  expect(runLauncherWithPreload(tree.binPath)).toEqual({ status: 0, stdout: "superman 0.1.0\n", stderr: "" });

  expectLauncherFailure(
    runLauncherWithPreload(
      tree.binPath,
      'Object.defineProperty(process,"platform",{value:"win32"});Object.defineProperty(process,"arch",{value:"x64"});',
    ),
    "unsupported platform win32-x64",
  );
  expectLauncherFailure(
    runLauncherWithPreload(
      tree.binPath,
      'Object.defineProperty(process,"platform",{value:"darwin"});Object.defineProperty(process,"arch",{value:"x64"});',
    ),
    "unsupported platform darwin-x64",
  );
  expectLauncherFailure(
    runLauncherWithPreload(tree.binPath, 'Object.defineProperty(process.versions,"node",{value:"22.9.0"});'),
    "incompatible Node runtime",
  );
  expectLauncherFailure(
    runLauncherWithPreload(tree.binPath, 'Object.defineProperty(process.versions,"node",{value:"invalid"});'),
    "incompatible Node runtime",
  );

  const importedRes = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(tree.launcherMjs)});`],
    { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, encoding: "utf8", shell: false },
  );
  expectLauncherFailure(importedRes, "incompatible Node/npm invocation");
  expectLauncherFailure(
    runLauncherWithPreload(tree.binPath, undefined, { npm_config_omit: "dev,optional" }),
    "incompatible npm invocation",
  );
  expectLauncherFailure(
    runLauncherWithPreload(tree.binPath, undefined, { npm_config_optional: "false" }),
    "incompatible npm invocation",
  );
});

test("launcher fails closed on missing, tampered, or script-bearing launcher and platform package.json manifests", () => {
  const missingTree = createMinimalInstalledFixture();
  rmSync(missingTree.platformDir, { recursive: true, force: true });
  const missingRes = runLauncherWithPreload(missingTree.binPath);
  expectLauncherFailure(missingRes, "missing platform package");
  expect(missingRes.stderr).toContain("no runtime download or fallback install");

  const badLauncherTree = createMinimalInstalledFixture();
  writeFileSync(join(badLauncherTree.launcherDir, "package.json"), '{"name":"wrong","version":"0.1.0"}\n');
  expectLauncherFailure(runLauncherWithPreload(badLauncherTree.binPath), "launcher package.json mismatch");

  const badLauncherJsonTree = createMinimalInstalledFixture();
  writeFileSync(join(badLauncherJsonTree.launcherDir, "package.json"), "{bad-json");
  expectLauncherFailure(runLauncherWithPreload(badLauncherJsonTree.binPath), "invalid JSON");

  const missingLauncherJsonTree = createMinimalInstalledFixture();
  rmSync(join(missingLauncherJsonTree.launcherDir, "package.json"));
  expectLauncherFailure(runLauncherWithPreload(missingLauncherJsonTree.binPath), "missing launcher package.json");

  const symLauncherJsonTree = createMinimalInstalledFixture();
  const extJson = join(missingTree.root, "ext.json");
  writeFileSync(extJson, "{}\n");
  rmSync(join(symLauncherJsonTree.launcherDir, "package.json"));
  symlinkSync(extJson, join(symLauncherJsonTree.launcherDir, "package.json"));
  expectLauncherFailure(runLauncherWithPreload(symLauncherJsonTree.binPath), "must be a regular file");

  const undeclaredOptTree = createMinimalInstalledFixture();
  writeFileSync(join(undeclaredOptTree.launcherDir, "package.json"), '{"name":"superman-ai","version":"0.1.0"}\n');
  expectLauncherFailure(runLauncherWithPreload(undeclaredOptTree.binPath), "optionalDependencies mismatch");
});

test("launcher rejects scripts on launcher or platform manifests and os, cpu, or Linux libc target drift", () => {
  for (const badScripts of [{ postinstall: "node evil.js" }, null, 123, []]) {
    const launcherScriptTree = createMinimalInstalledFixture();
    const launcherManifest = JSON.parse(
      readFileSync(join(launcherScriptTree.launcherDir, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    launcherManifest.scripts = badScripts;
    writeFileSync(join(launcherScriptTree.launcherDir, "package.json"), `${JSON.stringify(launcherManifest)}\n`);
    expectLauncherFailure(runLauncherWithPreload(launcherScriptTree.binPath), "lifecycle scripts");

    const platScriptTree = createMinimalInstalledFixture();
    const platManifest = JSON.parse(readFileSync(join(platScriptTree.platformDir, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    platManifest.scripts = badScripts;
    writeFileSync(join(platScriptTree.platformDir, "package.json"), `${JSON.stringify(platManifest)}\n`);
    expectLauncherFailure(runLauncherWithPreload(platScriptTree.binPath), "lifecycle scripts");
  }

  const hostSpec = NPM_PLATFORM_SPECS[HOST_PLATFORM_KEY];
  for (const patch of [
    { os: ["freebsd"] },
    { os: [hostSpec.os, "freebsd"] },
    { cpu: ["ia32"] },
    { cpu: [hostSpec.cpu, "ia32"] },
  ]) {
    const targetTree = createMinimalInstalledFixture();
    const manifest = JSON.parse(readFileSync(join(targetTree.platformDir, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    Object.assign(manifest, patch);
    writeFileSync(join(targetTree.platformDir, "package.json"), `${JSON.stringify(manifest)}\n`);
    expectLauncherFailure(runLauncherWithPreload(targetTree.binPath), "target mismatch");
  }

  const validLinuxTree = createMinimalInstalledFixture("linux-x64");
  expect(runLauncherWithPreload(validLinuxTree.binPath, LINUX_X64_PRELOAD)).toEqual({
    status: 0,
    stdout: "superman 0.1.0\n",
    stderr: "",
  });
  for (const badLibc of [undefined, ["musl"], ["glibc", "musl"]]) {
    const linuxTree = createMinimalInstalledFixture("linux-x64");
    const manifest = JSON.parse(readFileSync(join(linuxTree.platformDir, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    if (badLibc === undefined) delete manifest.libc;
    else manifest.libc = badLibc;
    writeFileSync(join(linuxTree.platformDir, "package.json"), `${JSON.stringify(manifest)}\n`);
    expectLauncherFailure(runLauncherWithPreload(linuxTree.binPath, LINUX_X64_PRELOAD), "target mismatch");
  }
});

test("launcher fails closed on missing, symlinked, empty, non-executable, or unspawnable binaries and canonical assets", () => {
  const nonExecBinTree = createMinimalInstalledFixture();
  chmodSync(join(nonExecBinTree.platformDir, "superman"), 0o644);
  expectLauncherFailure(runLauncherWithPreload(nonExecBinTree.binPath), "empty or not executable");

  const emptyBinTree = createMinimalInstalledFixture();
  writeFileSync(join(emptyBinTree.platformDir, "superman"), "", { mode: 0o755 });
  expectLauncherFailure(runLauncherWithPreload(emptyBinTree.binPath), "empty or not executable");

  const missingAssetTree = createMinimalInstalledFixture();
  rmSync(join(missingAssetTree.platformDir, "schema", "config.v1.json"));
  expectLauncherFailure(runLauncherWithPreload(missingAssetTree.binPath), "missing canonical asset");

  const missingAssetDirTree = createMinimalInstalledFixture();
  rmSync(join(missingAssetDirTree.platformDir, "schema"), { recursive: true, force: true });
  expectLauncherFailure(runLauncherWithPreload(missingAssetDirTree.binPath), "missing canonical asset directory");

  const symAssetDirTree = createMinimalInstalledFixture();
  const extDir = makeTempDir("superman-ext-dir-");
  rmSync(join(symAssetDirTree.platformDir, "schema"), { recursive: true, force: true });
  symlinkSync(extDir, join(symAssetDirTree.platformDir, "schema"));
  expectLauncherFailure(runLauncherWithPreload(symAssetDirTree.binPath), "invalid canonical asset directory");

  const symAssetTree = createMinimalInstalledFixture();
  rmSync(join(symAssetTree.platformDir, "LICENSE"));
  symlinkSync(join(REPO_ROOT, "LICENSE"), join(symAssetTree.platformDir, "LICENSE"));
  expectLauncherFailure(runLauncherWithPreload(symAssetTree.binPath), "canonical asset must be a regular file");

  const spawnErrTree = createMinimalInstalledFixture();
  writeFileSync(join(spawnErrTree.platformDir, "superman"), "#!/nonexistent/interpreter\n", { mode: 0o755 });
  expectLauncherFailure(runLauncherWithPreload(spawnErrTree.binPath), "failed to execute compiled binary");
});
