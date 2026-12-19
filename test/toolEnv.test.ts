import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { linkSnapshotNodeModules, toolEnvironment } from "../src/toolEnv.ts";
import { inheritedEnvironment } from "./support/execHost.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a reviewed tool gets node_modules/.bin first, no TSRS_FAST, and pnpm safety guards", () => {
  expect(toolEnvironment("/repo", { PATH: "/usr/bin", TSRS_FAST: "1", HOME: "/home/x" })).toEqual({
    PATH: "/repo/node_modules/.bin:/usr/bin",
    TSRS_FAST: undefined,
    HOME: "/home/x",
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
    PNPM_CONFIG_IGNORE_SCRIPTS: "true",
    PNPM_CONFIG_IGNORE_PNPMFILE: "true",
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
  });
  expect(toolEnvironment("/repo", { HOME: "/home/x" }).PATH).toBe("/repo/node_modules/.bin");
  expect(toolEnvironment("/repo", { PATH: "" }).PATH).toBe("/repo/node_modules/.bin");
});

test("toolEnvironment overrides conflicting caller-supplied PNPM_CONFIG_* values", () => {
  const result = toolEnvironment("/repo", {
    PATH: "/usr/bin",
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "install",
    PNPM_CONFIG_IGNORE_SCRIPTS: "false",
    PNPM_CONFIG_IGNORE_PNPMFILE: "false",
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "true",
  });
  expect(result.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN).toBe("false");
  expect(result.PNPM_CONFIG_IGNORE_SCRIPTS).toBe("true");
  expect(result.PNPM_CONFIG_IGNORE_PNPMFILE).toBe("true");
  expect(result.PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS).toBe("false");
});

test("without an explicit environment a tool starts from the caller's", () => {
  expect(toolEnvironment("/repo", undefined).HOME).toBe(process.env.HOME);
});

test("the test host's inherited PATH rule is toolEnvironment's", () => {
  const root = join("/fixture", "repo");
  expect(inheritedEnvironment(root).PATH).toBe(toolEnvironment(root, process.env).PATH);
  expect(inheritedEnvironment(root).TSRS_FAST).toBe(process.env.TSRS_FAST);
});

test("linkSnapshotNodeModules creates isolated per-entry symlinks and handles missing or non-directory inputs", () => {
  const work = mkdtempSync(join(tmpdir(), "superman-toolenv-nm-"));
  tempDirs.push(work);

  const sourceNm = join(work, "store-node_modules");
  mkdirSync(join(sourceNm, ".pnpm", "demo@1.0.0", "node_modules", "demo"), { recursive: true });
  mkdirSync(join(sourceNm, "@scope", "pkg"), { recursive: true });
  mkdirSync(join(sourceNm, ".bin"), { recursive: true });
  mkdirSync(join(sourceNm, ".vitest-cache"), { recursive: true });
  writeFileSync(join(sourceNm, ".pnpm", "demo@1.0.0", "node_modules", "demo", "index.js"), "export {};\n");
  writeFileSync(join(sourceNm, ".pnpm", "demo@1.0.0", "node_modules", "demo", "cli.js"), "#!/usr/bin/env node\n");
  symlinkSync(join(".pnpm", "demo@1.0.0", "node_modules", "demo"), join(sourceNm, "demo"));
  symlinkSync(join("..", ".pnpm", "demo@1.0.0", "node_modules", "demo", "cli.js"), join(sourceNm, ".bin", "demo-cli"));
  symlinkSync(join(".pnpm", "missing@1.0.0", "node_modules", "missing"), join(sourceNm, "broken-pkg"));
  symlinkSync(join("..", ".pnpm", "missing@1.0.0", "cli.js"), join(sourceNm, ".bin", "broken-cli"));
  writeFileSync(join(sourceNm, ".modules.yaml"), "layoutVersion: 5\n");
  writeFileSync(join(sourceNm, ".vitest-cache", "old.json"), "{}\n");

  const repo = join(work, "repo");
  const snap = join(work, "snap");
  mkdirSync(repo);
  mkdirSync(snap);
  symlinkSync(sourceNm, join(repo, "node_modules"));

  linkSnapshotNodeModules(repo, snap);

  const snapNm = join(snap, "node_modules");
  expect(lstatSync(snapNm).isDirectory()).toBe(true);
  expect(lstatSync(snapNm).isSymbolicLink()).toBe(false);
  expect(readlinkSync(join(snapNm, "demo"))).toBe(realpathSync(join(sourceNm, "demo")));
  expect(readlinkSync(join(snapNm, "@scope"))).toBe(realpathSync(join(sourceNm, "@scope")));
  expect(readlinkSync(join(snapNm, ".pnpm"))).toBe(realpathSync(join(sourceNm, ".pnpm")));
  expect(readdirSync(snapNm).includes("broken-pkg")).toBe(false);
  expect(existsSync(join(snapNm, ".modules.yaml"))).toBe(false);
  expect(existsSync(join(snapNm, ".vitest-cache"))).toBe(false);
  const snapBin = join(snapNm, ".bin");
  expect(lstatSync(snapBin).isDirectory()).toBe(true);
  expect(lstatSync(snapBin).isSymbolicLink()).toBe(false);
  expect(readdirSync(snapBin)).toEqual(["demo-cli"]);
  expect(readlinkSync(join(snapBin, "demo-cli"))).toBe(realpathSync(join(sourceNm, ".bin", "demo-cli")));
  mkdirSync(join(snapNm, ".vite"), { recursive: true });
  writeFileSync(join(snapNm, ".vite", "cache.json"), "{}\n");
  expect(existsSync(join(sourceNm, ".vite"))).toBe(false);

  linkSnapshotNodeModules(repo, snap);
  expect(existsSync(join(snapNm, ".vite", "cache.json"))).toBe(true);

  linkSnapshotNodeModules(repo, join(work, "missing-snap"));
  expect(existsSync(join(work, "missing-snap"))).toBe(false);

  const noBinRepo = join(work, "no-bin-repo");
  const noBinSnap = join(work, "no-bin-snap");
  mkdirSync(join(noBinRepo, "node_modules", "plain-pkg"), { recursive: true });
  mkdirSync(noBinSnap);
  linkSnapshotNodeModules(noBinRepo, noBinSnap);
  expect(readlinkSync(join(noBinSnap, "node_modules", "plain-pkg"))).toBe(
    realpathSync(join(noBinRepo, "node_modules", "plain-pkg")),
  );
  expect(existsSync(join(noBinSnap, "node_modules", ".bin"))).toBe(false);

  const fileBinRepo = join(work, "file-bin-repo");
  const fileBinSnap = join(work, "file-bin-snap");
  mkdirSync(join(fileBinRepo, "node_modules"), { recursive: true });
  writeFileSync(join(fileBinRepo, "node_modules", ".bin"), "not-a-dir");
  mkdirSync(fileBinSnap);
  linkSnapshotNodeModules(fileBinRepo, fileBinSnap);
  expect(existsSync(join(fileBinSnap, "node_modules", ".bin"))).toBe(false);

  const fileNmRepo = join(work, "file-nm-repo");
  const fileNmSnap = join(work, "file-nm-snap");
  mkdirSync(fileNmRepo);
  writeFileSync(join(fileNmRepo, "node_modules"), "not-a-dir");
  mkdirSync(fileNmSnap);
  linkSnapshotNodeModules(fileNmRepo, fileNmSnap);
  expect(existsSync(join(fileNmSnap, "node_modules"))).toBe(false);

  const absentNmRepo = join(work, "absent-nm-repo");
  const absentNmSnap = join(work, "absent-nm-snap");
  mkdirSync(absentNmRepo);
  mkdirSync(absentNmSnap);
  linkSnapshotNodeModules(absentNmRepo, absentNmSnap);
  expect(existsSync(join(absentNmSnap, "node_modules"))).toBe(false);
});
