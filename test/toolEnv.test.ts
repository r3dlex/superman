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
import { sanitizeChildToolEnv } from "../src/exec.ts";
import {
  countLeftOut,
  declaredNameError,
  linkSnapshotNodeModules,
  pickSet,
  toolEnvironment,
  wholeCallerEnvironment,
  withLeftOut,
} from "../src/toolEnv.ts";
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

const EVERY_TOOL = [
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "USERPROFILE",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "CI",
  "FORCE_COLOR",
  "NO_COLOR",
  "NODE_ENV",
  "SUPERMAN_DENO_BIN",
  "SUPERMAN_NODE_BIN",
  "DENO_BIN",
  "ARCHGATE_BIN",
  "TRIVY_BIN",
  "PROTO_HOME",
  "PNPM_HOME",
  "VOLTA_HOME",
  "NVM_DIR",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  "MISE_DATA_DIR",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "RUSTUP_TOOLCHAIN",
  "MIX_HOME",
  "HEX_HOME",
  "DOTNET_ROOT",
  "NUGET_PACKAGES",
  "STACK_ROOT",
  "CABAL_DIR",
  "VIRTUAL_ENV",
];
const STAGED_INDEX = ["GIT_INDEX_FILE", "GIT_DIR"];
const TRIVY = [
  "TRIVY_CACHE_DIR",
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];
const UNLISTED = [
  "CALLER_SETTING",
  "NODE_OPTIONS",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "TRIVY_SEVERITY",
  "NPM_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
  "OPENAI_API_KEY",
];
const SET_BY_SUPERMAN = {
  PATH: "/repo/node_modules/.bin:/usr/bin",
  PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
  PNPM_CONFIG_IGNORE_SCRIPTS: "true",
  PNPM_CONFIG_IGNORE_PNPMFILE: "true",
  PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
};
const CALLER = {
  PATH: "/usr/bin",
  ...Object.fromEntries([...EVERY_TOOL, ...STAGED_INDEX, ...TRIVY, ...UNLISTED].map((name) => [name, `of ${name}`])),
};

function valuesOf(names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, `of ${name}`]));
}

test("a tool receives the listed names the caller set and superman's values, nothing else", () => {
  expect(toolEnvironment("/repo", CALLER)).toEqual({ ...valuesOf(EVERY_TOOL), ...SET_BY_SUPERMAN });
});

test("a tool that reads the staged index also receives the index and the git directory", () => {
  expect(toolEnvironment("/repo", CALLER, { also: "stagedIndex" })).toEqual({
    ...valuesOf([...EVERY_TOOL, ...STAGED_INDEX]),
    ...SET_BY_SUPERMAN,
  });
});

test("Trivy also receives its cache folder, the proxies and the certificates", () => {
  expect(toolEnvironment("/repo", CALLER, { also: "trivy" })).toEqual({
    ...valuesOf([...EVERY_TOOL, ...TRIVY]),
    ...SET_BY_SUPERMAN,
  });
});

test("a listed name the caller did not set is absent", () => {
  const result = toolEnvironment("/repo", { PATH: "/usr/bin" }, { also: "trivy", declared: ["CALLER_SETTING"] });
  expect(result).toStrictEqual({ ...SET_BY_SUPERMAN, TSRS_FAST: undefined });
  expect(Object.hasOwn(result, "HOME")).toBe(false);
});

test("a declared name reaches the tool, and a value superman sets for that tool stands over it", () => {
  const needs = { declared: ["CALLER_SETTING", "NODE_OPTIONS"], set: { NODE_OPTIONS: "superman's" } };
  expect(toolEnvironment("/repo", CALLER, needs)).toEqual({
    ...valuesOf([...EVERY_TOOL, "CALLER_SETTING"]),
    NODE_OPTIONS: "superman's",
    ...SET_BY_SUPERMAN,
  });
});

test("a sanitized tool also receives the git values that ignore the user's git configuration", () => {
  const caller = { ...CALLER, GIT_CONFIG_GLOBAL: "/caller/gitconfig", GH_TOKEN: "secret" };
  const result = toolEnvironment("/repo", caller, { sanitized: true, also: "stagedIndex", declared: ["GH_TOKEN"] });
  expect(result).toEqual({
    ...valuesOf(EVERY_TOOL),
    ...sanitizeChildToolEnv({}),
    ...SET_BY_SUPERMAN,
  });
  expect(Object.hasOwn(result, "GH_TOKEN")).toBe(false);
  expect(Object.hasOwn(result, "GIT_INDEX_FILE")).toBe(false);
});

test("toolEnvironment drops disallowed declared names even without sanitized", () => {
  const caller = {
    PATH: "/usr/bin",
    GH_TOKEN: "secret",
    gh_token: "lower-secret",
    SUPERMAN_APP_PRIVATE_KEY: "pem",
    superman_app_private_key: "lower-pem",
    CALLER_SETTING: "allowed",
  };
  const result = toolEnvironment("/repo", caller, {
    declared: ["GH_TOKEN", "gh_token", "SUPERMAN_APP_PRIVATE_KEY", "superman_app_private_key", "CALLER_SETTING"],
  });
  expect(result).toEqual({ CALLER_SETTING: "allowed", ...SET_BY_SUPERMAN });
  expect(Object.hasOwn(result, "GH_TOKEN")).toBe(false);
  expect(Object.hasOwn(result, "gh_token")).toBe(false);
});

test("prototype properties like toString and constructor never leak unless set as own properties", () => {
  expect(pickSet).toBeTypeOf("function");
  const plainCaller: Record<string, string | undefined> = { PATH: "/usr/bin", UNSET_OWN: undefined };
  const picked = pickSet(plainCaller, ["toString", "constructor", "valueOf", "UNSET_OWN", "PATH"]);
  expect(Object.keys(picked)).toEqual(["PATH"]);
  expect(Object.hasOwn(picked, "toString")).toBe(false);
  expect(Object.hasOwn(picked, "constructor")).toBe(false);

  const inheritedCaller = Object.assign(Object.create({ CALLER_SETTING: "from-proto" }), {
    PATH: "/usr/bin",
  }) as Record<string, string | undefined>;
  const withoutOwn = toolEnvironment("/repo", inheritedCaller, {
    declared: ["toString", "constructor", "CALLER_SETTING"],
  });
  expect(Object.hasOwn(withoutOwn, "toString")).toBe(false);
  expect(Object.hasOwn(withoutOwn, "constructor")).toBe(false);
  expect(Object.hasOwn(withoutOwn, "CALLER_SETTING")).toBe(false);

  const withOwn: Record<string, string | undefined> = {
    PATH: "/usr/bin",
    toString: "own-to-string",
    constructor: "own-constructor",
  };
  const copiedOwn = toolEnvironment("/repo", withOwn, { declared: ["toString", "constructor"] });
  expect(Object.hasOwn(copiedOwn, "toString")).toBe(true);
  expect(copiedOwn.toString).toBe("own-to-string");
  expect(copiedOwn.constructor).toBe("own-constructor");
});

test("a tool that keeps the caller's environment receives every name and superman's values", () => {
  expect(wholeCallerEnvironment).toBeTypeOf("function");
  expect(wholeCallerEnvironment("/repo", CALLER)).toEqual({ ...CALLER, ...SET_BY_SUPERMAN });
  expect(wholeCallerEnvironment("/repo", undefined).HOME).toBe(process.env.HOME);
});

test("countLeftOut skips undefined caller entries and withLeftOut separates with one newline", () => {
  expect(countLeftOut).toBeTypeOf("function");
  expect(withLeftOut).toBeTypeOf("function");
  const caller = { PATH: "/usr/bin", UNSET: undefined, EXTRA: "1" };
  expect(countLeftOut(caller, { PATH: "/repo/node_modules/.bin:/usr/bin" })).toBe(1);
  expect(withLeftOut("failed\n\n", { leftOut: 2 })).toBe(
    "failed\n2 variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json",
  );
});

test("declaredNameError rejects invalid identifiers and case-insensitive superman or sanitized names", () => {
  expect(declaredNameError).toBeTypeOf("function");
  expect(declaredNameError("1BAD")).toBe("is not a valid variable name");
  expect(declaredNameError("BAD-1")).toBe("is not a valid variable name");
  expect(declaredNameError("_a1")).toBeUndefined();
  expect(declaredNameError("A")).toBeUndefined();
  expect(declaredNameError("superman_deno_bin")).toBeUndefined();
  expect(declaredNameError("path")).toBe("is set by superman for every tool");
  expect(declaredNameError("tsrs_fast")).toBe("is set by superman for every tool");
  expect(declaredNameError("gh_token")).toBe("belongs to a group no tool receives");
  expect(declaredNameError("github_token")).toBe("belongs to a group no tool receives");
  expect(declaredNameError("git_dir")).toBe("belongs to a group no tool receives");
  expect(declaredNameError("runner_os")).toBe("belongs to a group no tool receives");
  expect(declaredNameError("superman_app_private_key")).toBe("belongs to a group no tool receives");
  expect(declaredNameError("head_sha")).toBe("belongs to a group no tool receives");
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
